package com.claudebridge.app;

import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.BitmapShader;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ComposeShader;
import android.graphics.LinearGradient;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PorterDuff;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.SweepGradient;
import android.graphics.Typeface;
import android.os.Build;
import android.os.SystemClock;
import android.text.Layout;
import android.text.StaticLayout;
import android.text.TextPaint;
import android.text.TextUtils;
import android.view.MotionEvent;
import android.view.View;

import java.util.ArrayList;
import java.util.List;

/**
 * 手机操控的外壳：屏幕边一圈灯带 + 操作反馈（指尖、涟漪、拖尾、目标框、取景角、键帽签）+ 话卡。
 *
 * 话卡是同一个块（pod）的四种大小：结（待命）→ 珠（运行）→ 一行 → 卡；确认卡、完成后的回复行也长在它里面。
 * 动手之前调用方先报这一步要碰哪里（prepare），话卡按 ShellAvoid 的规则让开，并告诉调用方要等多久。
 *
 * 整个视图只有一只表：固定 4ms 一步往前推，排好的事件到点执行、弹簧每步积分一次，onDraw 只读当前的量画出来。
 * 没有第二个驱动，所以帧间隔忽长忽短时轨迹不变。视图本身不可触摸（全屏画层），触摸由宿主的触层转进 handleTouch。
 */
public class ShellView extends View {
    public interface ChoiceCb { void onChoice(int which); }
    public interface Host {
        void onTouchRegion(int x, int y, int w, int h);
        void onStop();
        /** reply=true：在话卡里回一句；false：待命时下指令。宿主把输入条摆到 onInputBox 给的位置上。 */
        void onAsk(boolean reply);
        void onInputBox(int x, int y, int w, int h, boolean show);
        void onSend();
        void onOpenSession();
        void onUnmount();
        void onOutsideTouch();
    }

    // —— 一只表 ——
    private static final double STEP = 4;
    private double T = 0, acc = 0;
    private long lastReal = 0;
    private static final class Sp {
        float x, v, to, k, c;
        Sp(float x, float k, float z) { this.x = this.to = x; set(k, z); }
        void set(float k, float z) { this.k = k; this.c = (float) (2 * z * Math.sqrt(k)); }
        void snap(float v0) { x = to = v0; v = 0; }
        boolean step(float h) {
            if (x == to && v == 0) return false;
            v += (-k * (x - to) - c * v) * h;
            x += v * h;
            if (Math.abs(x - to) < 0.002f && Math.abs(v) < 0.04f) { x = to; v = 0; }
            return true;
        }
    }
    private final List<Sp> springs = new ArrayList<>();
    private Sp sp(float x, float k, float z) { Sp s = new Sp(x, k, z); springs.add(s); return s; }
    private static final class Ev { double t; Runnable r; }
    private final List<Ev> queue = new ArrayList<>();
    private void at(double delay, Runnable r) {
        Ev e = new Ev(); e.t = T + Math.max(0, delay); e.r = r;
        int i = queue.size();
        while (i > 0 && queue.get(i - 1).t > e.t) i--;
        queue.add(i, e);
        kick();
    }

    // —— 尺寸 ——
    private final float den;
    private float d(float v) { return v * den; }
    private float W, H, sbTop, nbH, radius;
    private float cutD, cutCx, cutTop; private boolean hasCut;
    private final ShellAvoid.Env env = new ShellAvoid.Env();

    // —— 弹簧 ——
    private final Sp Px = sp(0, 430, 0.84f), Py = sp(0, 430, 0.84f), Pw = sp(0, 430, 0.84f), Ph = sp(0, 430, 0.9f), Pr = sp(0, 430, 1f);
    private final Sp oPod = sp(0, 1100, 1), oKnot = sp(1, 520, 1), oMark = sp(0, 640, 1), oText = sp(0, 760, 1), oStop = sp(0, 760, 1),
            oCf = sp(0, 520, 1), oRp = sp(0, 520, 1), oKchip = sp(0, 900, 1), oTag = sp(0, 900, 1), oPress = sp(0, 1200, 0.7f), oHint = sp(0, 520, 0.8f);
    private final Sp rR = sp(0, 150, 1), rG = sp(0, 150, 1), rB = sp(0, 150, 1), rBias = sp(0, 150, 1), rDock = sp(0, 170, 1), rSteady = sp(0, 150, 1);
    private final Sp mDash = sp(0, 240, 1), mR = sp(0, 200, 1), mG = sp(0, 200, 1), mB = sp(0, 200, 1), mA = sp(0, 300, 1);
    private final Sp fX = sp(0, 520, 0.92f), fY = sp(0, 520, 0.92f), fS = sp(1, 950, 0.6f), fA = sp(0, 760, 1);
    private final Sp f2X = sp(0, 520, 0.92f), f2Y = sp(0, 520, 0.92f), f2A = sp(0, 760, 1);
    private final Sp mX = sp(0, 170, 1);

    // —— 状态 ——
    private static final int OFF = 0, M_KNOT = 1, M_BEAD = 2, M_SAY = 3, M_CONFIRM = 4, M_DONE = 5, M_STOPPED = 6, M_INPUT = 7;
    private static final int ST_IDLE = 0, ST_RUN = 1, ST_NEED = 2, ST_DONE = 3, ST_ERR = 4;
    private int mode = OFF, st = ST_IDLE;
    private ShellAvoid.Place at0 = new ShellAvoid.Place(ShellAvoid.TOP, ShellAvoid.KNOT, 0);
    private float wantH;
    private final List<RectF> hot = new ArrayList<>(), lockHot = new ArrayList<>();
    private RectF focusHot;
    private float imeTop = -1;
    private int token, restoreTok, fingerTok, biasTok, kchipTok, tagTok, tapSeq;
    private boolean hopping, again, armed, capturing, guard, taken;
    private float ringFrom, ringTo; private double ringT0, ringDur = 1;
    private float biasAng = (float) (-Math.PI / 2), biasGoal = (float) (-Math.PI / 2), ringAng;
    private String agent = "claude";
    private final Host host;

    // —— 一次性的反馈 ——
    private static final class Rip { float x, y; double t0; boolean user; }
    private final List<Rip> ripples = new ArrayList<>();
    private static final class Tr { float x, y; double t; }
    private final List<Tr> trail = new ArrayList<>(), trail2 = new ArrayList<>();
    private static final class Swipe { float x1, y1, x2, y2, bx1, by1, bx2, by2; double t0, ms; boolean two; }
    private Swipe swipe;
    private double longT0 = -1, longMs, shotT0 = -1, pulseT0 = -1, targetT0 = -1;
    private int pulseDir = 1;
    private RectF targetBox;
    private float tagX, tagY, kchipW;
    private String kchipGlyph = "back", kchipLabel = "";

    // —— 文字 ——
    private final TextPaint tpSay = new TextPaint(Paint.ANTI_ALIAS_FLAG), tpQ = new TextPaint(Paint.ANTI_ALIAS_FLAG),
            tpD = new TextPaint(Paint.ANTI_ALIAS_FLAG), tpBtn = new TextPaint(Paint.ANTI_ALIAS_FLAG), tpHd = new TextPaint(Paint.ANTI_ALIAS_FLAG),
            tpChip = new TextPaint(Paint.ANTI_ALIAS_FLAG);
    private StaticLayout sayL, prevL, qL, dL;
    private double prevT0 = -1;
    private final double[] lineT0 = new double[8];
    private int linesShown;
    private String sayText = "", lastSaid = "", hdName = "", hdTag = "", fieldHint = "", notice = "";
    private String[] btns = new String[0];
    private ChoiceCb choiceCb;
    private int picked = -1;
    private double cfT0;
    private boolean typing;
    private String draft = "";

    // —— 画笔 ——
    private final Paint pFill = new Paint(Paint.ANTI_ALIAS_FLAG), pStroke = new Paint(Paint.ANTI_ALIAS_FLAG),
            pRing = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG | Paint.DITHER_FLAG),   // 遮罩是 1/3 大小放大上来的：不平滑取样就是一格一格的条纹
           
            pCore = new Paint(Paint.ANTI_ALIAS_FLAG), pBmp = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG), pPod = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Path screenPath = new Path(), tmpPath = new Path();
    private final RectF rf = new RectF();
    private Bitmap glowMask;
    private BitmapShader glowShader;
    private SweepGradient sweep;
    private final Matrix mtx = new Matrix();
    private final int[] sweepCols = new int[73];
    private final float[] sweepPos = new float[73];
    private long sweepKey = Long.MIN_VALUE;
    private Bitmap markBmp; private String markKey = "";

    public ShellView(Context ctx, Host host) {
        super(ctx);
        this.host = host;
        den = ctx.getResources().getDisplayMetrics().density;
        for (int i = 0; i <= 72; i++) sweepPos[i] = i / 72f;
        tpSay.setTextSize(d(15)); tpSay.setLetterSpacing(0.01f);
        tpQ.setTextSize(d(16)); tpQ.setTypeface(Typeface.create(Typeface.DEFAULT, Typeface.BOLD));
        tpD.setTextSize(d(13.5f));
        tpBtn.setTextSize(d(15)); tpBtn.setTypeface(Typeface.create(Typeface.DEFAULT, Typeface.BOLD)); tpBtn.setTextAlign(Paint.Align.CENTER);
        tpHd.setTextSize(d(14)); tpHd.setTypeface(Typeface.create(Typeface.DEFAULT, Typeface.BOLD));
        tpChip.setTextSize(d(13.5f)); tpChip.setTypeface(Typeface.create(Typeface.DEFAULT, Typeface.BOLD));
        pStroke.setStyle(Paint.Style.STROKE);
        pCore.setStyle(Paint.Style.STROKE);
        setColor(COL_RUN, true);
    }

    // ———————————————————————— 颜色 ————————————————————————
    // 朱只给「正在发生」；待用户处理 = 琥珀，已完成 = 蓝，失败 = 玫红（同主页通览的状态环）。不取任何一家 agent 的品牌色。
    private static final int COL_RUN = 0, COL_NEED = 1, COL_DONE = 2, COL_ERR = 3, COL_INK = 4;
    private static final int[][] DARK = { { 238, 96, 66 }, { 236, 188, 78 }, { 127, 176, 236 }, { 240, 103, 122 }, { 241, 236, 226 } };
    private static final int[][] LIGHT = { { 204, 62, 40 }, { 214, 152, 22 }, { 63, 125, 200 }, { 198, 63, 82 }, { 29, 27, 24 } };
    private boolean dark() { return (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES; }
    private int[] col(int n) { return (dark() ? DARK : LIGHT)[n]; }
    private int ringCol = COL_RUN;
    private void setColor(int n, boolean instant) {
        ringCol = n;
        int[] c = col(n);
        rR.to = c[0]; rG.to = c[1]; rB.to = c[2];
        if (instant) { rR.snap(c[0]); rG.snap(c[1]); rB.snap(c[2]); }
    }
    private void setMark(int s) {
        st = s;
        int[] c = col(s == ST_NEED ? COL_NEED : s == ST_DONE ? COL_DONE : s == ST_ERR ? COL_ERR : COL_INK);
        mR.to = c[0]; mG.to = c[1]; mB.to = c[2];
        mDash.to = s == ST_RUN ? 24 : s == ST_IDLE ? 0 : 100;
        mA.to = s == ST_IDLE ? 0 : s == ST_RUN ? 0.5f : 1;
    }
    private int inkA(float a) { int[] c = col(COL_INK); return Color.argb(Math.round(255 * clamp(a)), c[0], c[1], c[2]); }
    private int liveA(float a) { int[] c = col(COL_RUN); return Color.argb(Math.round(255 * clamp(a)), c[0], c[1], c[2]); }
    private int podBg() { return dark() ? 0xFF202022 : 0xFFFAF9F6; }
    private int priBg() { return dark() ? 0xFFEBE5D8 : 0xFF1D1B18; }
    private int priInk() { return dark() ? 0xFF151412 : 0xFFF6F3EC; }

    // ———————————————————————— 几何 ————————————————————————
    @Override protected void onSizeChanged(int w, int h, int ow, int oh) {
        W = w; H = h;
        readInsets();
        buildMask();
        if (mode != OFF) { relayout(); snapPod(); }
        kick();
    }
    private void readInsets() {
        int sb = 0, nb = 0;
        int id = getResources().getIdentifier("status_bar_height", "dimen", "android");
        if (id > 0) sb = getResources().getDimensionPixelSize(id);
        id = getResources().getIdentifier("navigation_bar_height", "dimen", "android");
        if (id > 0) nb = getResources().getDimensionPixelSize(id);
        float r = 0;
        try {
            android.view.WindowInsets wi = getRootWindowInsets();
            if (wi != null) {
                if (Build.VERSION.SDK_INT >= 30) {
                    android.graphics.Insets bars = wi.getInsetsIgnoringVisibility(android.view.WindowInsets.Type.systemBars());
                    if (bars.top > 0) sb = bars.top;
                    nb = bars.bottom;
                }
                if (Build.VERSION.SDK_INT >= 31) {
                    android.view.RoundedCorner rc = wi.getRoundedCorner(android.view.RoundedCorner.POSITION_TOP_LEFT);
                    if (rc != null) r = rc.getRadius();
                }
            }
        } catch (Exception ignored) {}
        sbTop = sb; nbH = Math.max(nb, d(12));
        radius = r > 0 ? r : d(22);
        screenPath.reset();
        screenPath.addRoundRect(0, 0, W, H, radius, radius, Path.Direction.CW);
    }
    @Override public android.view.WindowInsets onApplyWindowInsets(android.view.WindowInsets insets) {
        post(() -> { if (W > 0) { float r0 = radius, s0 = sbTop; readInsets(); if (r0 != radius) buildMask(); if (s0 != sbTop && mode != OFF) relayout(); kick(); } });
        return super.onApplyWindowInsets(insets);
    }
    /** 摄像头孔（直径、圆心 x、上沿）：待命时那一小段结贴在它下面。 */
    public void setCutout(float D, float cx, float top) {
        cutD = D; cutCx = cx; cutTop = top; hasCut = D > 0;
        if (mode != OFF) relayout();
        emitTouch();
        kick();
    }
    private ShellAvoid.Env env() {
        env.W = W; env.top = Math.max(sbTop, hasCut ? cutTop + cutD : 0);
        env.bottom = imeTop > 0 ? imeTop : H - nbH;
        env.cardX = d(10); env.lineH = d(44); env.bead = d(34); env.gap = d(8);
        env.knotW = d(46); env.knotH = d(5);
        env.knotCx = hasCut ? cutCx : W / 2;
        env.knotY = hasCut ? cutTop + cutD + d(4) : Math.max(d(4), sbTop - d(9));
        return env;
    }
    private List<RectF> allHot() {
        List<RectF> a = new ArrayList<>(hot);
        if (focusHot != null) a.add(focusHot);
        a.addAll(lockHot);
        return a;
    }
    private int wantTier() { return mode == M_KNOT || mode == OFF ? ShellAvoid.KNOT : mode == M_BEAD ? ShellAvoid.BEAD : ShellAvoid.CARD; }
    private boolean open() { return at0.tier == ShellAvoid.CARD || at0.tier == ShellAvoid.LINE; }
    private final float[] radOut = new float[1];
    private RectF podTarget() { return ShellAvoid.rectFor(env(), at0.dock, at0.tier, at0.slot, wantH, radOut); }

    private void setTargets() {
        RectF r = podTarget();
        // 变窄（卡收成珠）和珠子横向挪：左右两边放缓到和标志同一根弹簧，标志始终在块里、不被裁掉；变宽照旧快、略过冲
        boolean slow = r.width() < Pw.to - 1 || (Math.abs(r.width() - Pw.to) < 1 && Math.abs(r.left - Px.to) > 1);
        Px.set(slow ? 170 : 430, slow ? 1 : 0.84f); Pw.set(slow ? 170 : 430, slow ? 1 : 0.84f);
        Px.to = r.left; Py.to = r.top; Pw.to = r.width(); Ph.to = r.height(); Pr.to = radOut[0];
        boolean card = at0.tier == ShellAvoid.CARD, op = open();
        boolean knot = at0.tier == ShellAvoid.KNOT;
        oPod.to = mode == OFF || (knot && !armed && oHint.to == 0) ? 0 : 1;
        oKnot.to = knot ? 1 : 0;
        oMark.to = knot ? 0 : 1;
        oText.to = op && (mode == M_SAY || mode == M_DONE || mode == M_STOPPED) ? 1 : 0;
        oStop.to = op && mode == M_SAY ? 1 : 0;
        oCf.to = card && mode == M_CONFIRM ? 1 : 0;
        oRp.to = card && (mode == M_DONE || mode == M_INPUT) ? 1 : 0;
        rDock.to = op ? 1 : 0;
        mX.to = op ? r.left + d(9) : r.left + (r.width() - d(34)) / 2;
        emitTouch();
        emitInputBox();
        kick();
    }
    private void snapPod() {
        for (Sp s : new Sp[] { Px, Py, Pw, Ph, Pr, oPod, oKnot, oMark, oText, oStop, oCf, oRp, mX }) s.snap(s.to);
    }
    /** 返回这一步要先让多久（毫秒）：没动 0，原地收成一行 110，换边 170，收成珠子或珠子横挪 260。 */
    private int relayout() {
        if (W <= 0) return 0;
        if (mode == OFF) { setTargets(); return 0; }
        if (hopping) { again = true; return 170; }
        ShellAvoid.Place res = ShellAvoid.place(env(), at0, wantTier(), wantH, allHot(), mode == M_CONFIRM || mode == M_INPUT, d(10));
        boolean moved = !res.same(at0);
        if (res.dock != at0.dock && at0.tier != ShellAvoid.KNOT && oPod.x > 0.5f) { hop(res); return 170; }
        boolean toBead = moved && res.tier == ShellAvoid.BEAD;
        at0 = res;
        setTargets();
        return toBead ? 260 : moved ? 110 : 0;
    }
    // 换边：不横穿屏幕。这一边沉回灯带里，一点亮光顺着两侧的灯带过去，再从另一边浮出来
    private void hop(final ShellAvoid.Place res) {
        hopping = true;
        final int from = at0.dock;
        oPod.to = 0;
        Py.to += from == ShellAvoid.TOP ? -d(12) : d(12);
        pulseT0 = T; pulseDir = from == ShellAvoid.TOP ? 1 : -1;
        at(120, () -> {
            at0 = res;
            hopping = false;
            setTargets();
            Px.snap(Px.to); Pw.snap(Pw.to); Ph.snap(Ph.to); Pr.snap(Pr.to);
            Py.snap(Py.to + (at0.dock == ShellAvoid.TOP ? -d(16) : d(16)));
            Py.to -= at0.dock == ShellAvoid.TOP ? -d(16) : d(16);
            for (Sp s : new Sp[] { oText, oStop, oMark, oCf, oRp, oKnot, mX }) s.snap(s.to);
            if (again) { again = false; relayout(); }
        });
        kick();
    }
    private void scheduleRestore() {
        final int my = ++restoreTok;
        // 让开之后不急着回来：动作连着来时来回伸缩最难看。安静 0.9 秒再恢复，而且只在原地恢复、不换回原来那一边
        at(900, () -> { if (my == restoreTok && hot.isEmpty()) relayout(); });
    }

    // ———————————————————————— 灯带 ————————————————————————
    private float ringP() { return lerp(ringFrom, ringTo, easeInOut((float) ((T - ringT0) / ringDur))); }
    private void ringGo(float to, double dur) { ringFrom = ringP(); ringTo = to; ringT0 = T; ringDur = dur; kick(); }
    private void lean(float x, float y) {
        biasGoal = (float) Math.atan2(y - H / 2, x - W / 2);
        if (rBias.x < 0.05f) biasAng = biasGoal;
        rBias.to = 1;
        final int my = ++biasTok;
        at(1200, () -> { if (my == biasTok) rBias.to = 0; });
    }
    /** 往里晕开的那一层：由窄到宽的二十层描边叠出来（越宽越淡），只在尺寸变了时画一次，存成 1/3 大小的遮罩。 */
    private void buildMask() {
        if (W <= 0 || H <= 0) return;
        try {
            int mw = Math.max(8, Math.round(W / 3)), mh = Math.max(8, Math.round(H / 3));
            Bitmap b = Bitmap.createBitmap(mw, mh, Bitmap.Config.ARGB_8888);
            Canvas c = new Canvas(b);
            c.scale(mw / W, mh / H);
            Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
            p.setStyle(Paint.Style.STROKE); p.setColor(Color.WHITE);
            c.clipPath(screenPath);
            float far = d(92);
            for (int i = 0; i < 20; i++) {
                p.setStrokeWidth((float) (d(3) * Math.pow(far / d(3), i / 19.0)));
                p.setAlpha(Math.round(255 * 0.105f * (float) Math.pow(1 - i / 20.0, 1.5)));
                c.drawPath(screenPath, p);
            }
            glowMask = b;
            glowShader = new BitmapShader(b, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP);
            mtx.reset(); mtx.setScale(W / mw, H / mh);
            glowShader.setLocalMatrix(mtx);
            sweepKey = Long.MIN_VALUE;
        } catch (Throwable e) { glowMask = null; glowShader = null; }
    }
    private void drawRing(Canvas c) {
        float p = ringP();
        if (p <= 0.002f || glowShader == null) return;
        float pu = -1;
        if (pulseT0 >= 0) { pu = (float) ((T - pulseT0) / 300); if (pu >= 1) { pulseT0 = -1; pu = -1; } }
        int cr = Math.round(rR.x), cg = Math.round(rG.x), cb = Math.round(rB.x);
        // 亮度是「绕屏幕中心的角度」的函数：能只画出一半（接管时从顶上放开）、能往动作那一侧偏、能顺着边走一个亮点
        long key = ((long) Math.round(p * 500) << 44) ^ ((long) Math.round(rBias.x * 200) << 34) ^ ((long) Math.round(biasAng * 100) << 24)
                ^ ((long) Math.round(rDock.x * 100) << 16) ^ ((long) at0.dock << 15) ^ ((long) Math.round(pu * 100) << 6) ^ ((long) (cr * 31 + cg * 17 + cb));
        if (sweep == null || key != sweepKey) {
            sweepKey = key;
            float dockA = at0.dock == ShellAvoid.TOP ? 0 : (float) Math.PI;       // 以顶边中点为 0、顺时针
            float biasA = biasAng + (float) Math.PI / 2;
            for (int i = 0; i <= 72; i++) {
                float a = (float) (i / 72.0 * Math.PI * 2);
                float dTop = Math.min(a, (float) (Math.PI * 2) - a);
                float mask = clamp((p * (float) Math.PI * 1.12f - dTop) / 0.3f);
                float v = 0.78f;
                float dd = angDist(a, biasA);
                v += rBias.x * 0.55f * (float) Math.exp(-(dd * dd) / 0.16f);
                dd = angDist(a, dockA);
                v += rDock.x * 0.22f * (float) Math.exp(-(dd * dd) / 0.5f);
                if (pu >= 0) {
                    float at = (pulseDir > 0 ? easeInOut(pu) : 1 - easeInOut(pu)) * (float) Math.PI;
                    float q = dTop - at;
                    v += 0.8f * (float) Math.sin(Math.PI * pu) * (float) Math.exp(-(q * q) / 0.1f);
                }
                sweepCols[i] = Color.argb(Math.round(255 * clamp(v * mask)), cr, cg, cb);
            }
            sweep = new SweepGradient(W / 2, H / 2, sweepCols, sweepPos);
            mtx.reset(); mtx.setRotate(-90, W / 2, H / 2);
            sweep.setLocalMatrix(mtx);
            pRing.setShader(new ComposeShader(sweep, glowShader, PorterDuff.Mode.DST_IN));
            pCore.setShader(sweep);
        }
        float breath = lerp(0.86f + 0.14f * (float) Math.sin(T / 3800 * Math.PI * 2), 1f, rSteady.x);
        float blink = 1;
        if (shotT0 >= 0) { float u = (float) ((T - shotT0) / 260); if (u < 1) blink = 1 - 0.9f * (float) Math.sin(Math.PI * clamp(u)); }
        int al = Math.round(255 * clamp(breath * blink));
        pRing.setAlpha(al);
        int sv = c.save();
        // 只画四边那一圈：中间整块是透明的，不让它白白过一遍混合
        if (Build.VERSION.SDK_INT >= 26) c.clipOutRect(d(50), d(50), W - d(50), H - d(50));
        c.drawRect(0, 0, W, H, pRing);
        c.restoreToCount(sv);
        pCore.setStrokeWidth(d(2.4f)); pCore.setAlpha(Math.round(al * 0.8f));
        c.drawPath(screenPath, pCore);
    }

    // ———————————————————————— 指尖 ————————————————————————
    private void land(float x, float y) {
        fingerTok++;
        if (fA.x < 0.08f) { fX.snap(x); fY.snap(y); fS.snap(1.7f); }
        fX.to = x; fY.to = y; fS.to = 1; fA.to = 1;
        lean(x, y);
    }
    private void lift() {
        fS.to = 1;
        final int my = fingerTok;
        at(720, () -> { if (my == fingerTok) { fA.to = 0; f2A.to = 0; } });
    }
    private void ripple(float x, float y, boolean user) { Rip r = new Rip(); r.x = x; r.y = y; r.t0 = T; r.user = user; ripples.add(r); kick(); }

    // ———————————————————————— 话 ————————————————————————
    private StaticLayout layout(CharSequence text, TextPaint tp, int width, int maxLines, float lineH) {
        StaticLayout.Builder b = StaticLayout.Builder.obtain(text, 0, text.length(), tp, Math.max(10, width))
                .setIncludePad(false).setMaxLines(maxLines).setEllipsize(TextUtils.TruncateAt.END);
        Paint.FontMetrics fm = tp.getFontMetrics();
        b.setLineSpacing(Math.max(0, lineH - (fm.descent - fm.ascent)), 1f);
        return b.build();
    }
    private int textW() { return Math.round(W - d(20) - d(52) - d(46)); }
    private float cardW() { return W - d(20); }
    private void setSay(String text, boolean streaming) {
        boolean cont = streaming && sayL != null && text.startsWith(sayText) && !sayText.isEmpty();
        if (!cont && sayL != null && oText.x > 0.05f) { prevL = sayL; prevT0 = T; }
        sayText = text;
        int was = cont ? sayL.getLineCount() : 0;
        sayL = layout(text, tpSay, textW(), 4, d(22));
        int n = Math.min(sayL.getLineCount(), lineT0.length);
        // 标志要先从正中走到左边：字等它让开再显；已经开着的卡换一句只等 0.11 秒
        double base = T + (open() ? 110 : 250);
        for (int i = cont ? Math.min(was, linesShown) : 0; i < n; i++) lineT0[i] = cont ? T : base + i * 150;
        linesShown = n;
        if (!text.isEmpty()) lastSaid = text;
    }
    private float sayH() { return sayL == null ? d(22) : sayL.getLineCount() * d(22); }

    // ———————————————————————— 对外接口（都在主线程调）————————————————————————
    /** 挂载了 Claude（待命）：摄像头孔下亮一小段结；卸载时熄掉。 */
    public void setArmed(boolean a) {
        armed = a;
        if (mode == OFF && a) { mode = M_KNOT; at0 = new ShellAvoid.Place(ShellAvoid.TOP, ShellAvoid.KNOT, 0); setTargets(); snapPod(); oPod.x = 0; oPod.to = 1; }
        else if (mode == M_KNOT && !a) { mode = OFF; setTargets(); }
        else setTargets();
    }
    public boolean isArmed() { return armed; }
    /** 拖着菊花靠近：结变大一点，示意「放这里」。 */
    public void setDropHint(boolean on) {
        oHint.to = on ? 1 : 0;
        if (mode == OFF && on) { at0 = new ShellAvoid.Place(ShellAvoid.TOP, ShellAvoid.KNOT, 0); setTargets(); snapPod(); }
        setTargets();
    }
    public boolean takenOver() { return taken; }
    /** 有会话开始操作这台手机：灯从顶上往两边画下去、在底边合上；结落下来变成珠。已经亮着就只更新是哪一家。 */
    public void takeover(String who) {
        if (who != null && !who.isEmpty() && !who.equals(agent)) { agent = who; markBmp = null; }
        if (taken) return;
        taken = true;
        if (mode == OFF || mode == M_KNOT || mode == M_STOPPED || mode == M_DONE) {
            if (mode == OFF) { at0 = new ShellAvoid.Place(ShellAvoid.TOP, ShellAvoid.KNOT, 0); mode = M_KNOT; setTargets(); snapPod(); }
            token++;
            mode = M_BEAD;
        }
        setMark(ST_RUN); setColor(COL_RUN, ringP() < 0.01f); rSteady.to = 0;
        ringGo(1, 860);
        relayout();
    }
    /** 会话交还手机：灯收回顶上；没有留着要看的话就回到结（没挂载则整个消失）。 */
    public void release() {
        if (!taken) return;
        taken = false;
        ringGo(0, 620);
        fA.to = 0; f2A.to = 0;
        if (mode == M_BEAD || mode == M_SAY) { token++; mode = armed ? M_KNOT : OFF; setMark(ST_IDLE); relayout(); }
    }
    /**
     * 模型说了一段话。fin = 这一轮的最后一句（卡留着、可以回一句）；state = "err" 时按失败显示。
     * streaming：同一句话越来越长地送来（挂载的那条路）——接着显示，不重新从头显。
     */
    public void say(String who, String text, boolean fin, String state, boolean streaming) {
        if (text == null || text.trim().isEmpty()) { if (fin) release(); return; }
        if (who != null && !who.isEmpty() && !who.equals(agent)) { agent = who; markBmp = null; }
        final int my = ++token;
        if (mode == OFF) { at0 = new ShellAvoid.Place(ShellAvoid.TOP, ShellAvoid.KNOT, 0); mode = M_KNOT; setTargets(); snapPod(); }
        setSay(text.trim(), streaming);
        typing = false; notice = "";
        if (fin) {
            boolean err = "err".equals(state);
            wantH = Math.max(d(52), sayH() + d(30)) + d(50);
            mode = M_DONE; setMark(err ? ST_ERR : ST_DONE);
            fieldHint = L.t(getContext(), "回复", "Reply");
            fA.to = 0; f2A.to = 0;
            taken = false;
            if (err) { setColor(COL_ERR, false); rSteady.to = 1; at(1400, () -> ringGo(0, 900)); }
            else ringGo(0, 900);
        } else {
            wantH = Math.max(d(52), sayH() + d(30));
            mode = M_SAY;
            if (st != ST_RUN) setMark(ST_RUN);
            double dwell = clamp(1700 + text.length() * 95, 2600, 9000);
            at(dwell, () -> { if (my == token && mode == M_SAY) { mode = M_BEAD; relayout(); } });
        }
        relayout();
    }
    /** 这一步要碰哪一块（屏幕像素）：话卡让开。返回动手前要等的毫秒数。zone 为 null = 这一步不碰屏幕。 */
    public int prepare(Rect zone) {
        if (zone == null || mode == OFF) return 0;
        restoreTok++;
        hot.clear();
        hot.add(new RectF(zone));
        return relayout();
    }
    /** 这一步做完了：禁区过一小会儿撤掉。 */
    public void actionDone() {
        if (hot.isEmpty()) return;
        final int my = restoreTok;
        at(240, () -> { if (my == restoreTok) { hot.clear(); scheduleRestore(); } });
    }
    public void fxTap(final float x, final float y, Rect box, boolean longPress, int durMs) {
        if (mode == OFF) return;
        land(x, y);
        if (box != null) { targetBox = new RectF(box); targetT0 = T; }
        if (longPress) {
            fS.to = 0.8f; longT0 = T; longMs = durMs;
            at(durMs, () -> { longT0 = -1; ripple(x, y, false); lift(); });
        } else {
            fS.to = 0.74f; ripple(x, y, false);
            at(90, this::lift);
        }
    }
    /** 滑动 / 拖动：holdMs > 0 时先在起点按住那么久再走。 */
    public void fxSwipe(float x1, float y1, float x2, float y2, int durMs, int holdMs) {
        if (mode == OFF) return;
        land(x1, y1);
        fS.to = 0.8f;
        final Swipe s = new Swipe(); s.x1 = x1; s.y1 = y1; s.x2 = x2; s.y2 = y2; s.ms = Math.max(60, durMs);
        if (holdMs > 0) { longT0 = T; longMs = holdMs; }
        at(holdMs, () -> { longT0 = -1; s.t0 = T; swipe = s; trail.clear(); });
        at(holdMs + s.ms, () -> { if (swipe == s) swipe = null; fX.snap(s.x2); fY.snap(s.y2); lift(); });
    }
    /** 双指缩放：两粒指尖从 cx 两侧张开或捏合。 */
    public void fxPinch(float cx, float cy, float scale, int durMs) {
        if (mode == OFF) return;
        float near = Math.min(W, H) * 0.09f, k = Math.max(1.3f, Math.min(4f, scale >= 1 ? scale : 1f / Math.max(0.05f, scale)));
        float far = Math.min(near * k, Math.min(cx, W - cx) - d(8));
        float d0 = scale >= 1 ? near : far, d1 = scale >= 1 ? far : near;
        land(cx - d0, cy);
        f2X.snap(cx + d0); f2Y.snap(cy); f2A.to = 1;
        fS.to = 0.8f;
        final Swipe s = new Swipe(); s.two = true; s.ms = Math.max(60, durMs); s.t0 = T;
        s.x1 = cx - d0; s.y1 = cy; s.x2 = cx - d1; s.y2 = cy; s.bx1 = cx + d0; s.by1 = cy; s.bx2 = cx + d1; s.by2 = cy;
        swipe = s; trail.clear(); trail2.clear();
        at(s.ms, () -> { if (swipe == s) swipe = null; lift(); });
    }
    /** 输入：字是一次写进框里的，框本身就看得见——只把框描出来、框角挂一枚键盘小签，不另外复写文字去挡画面。 */
    public void fxType(Rect field) {
        if (mode == OFF || field == null) return;
        targetBox = new RectF(field); targetT0 = T;
        lean(field.exactCenterX(), field.exactCenterY());
        tagX = field.left + d(12); tagY = field.top - d(3) - d(11);
        oTag.to = 1;
        final int my = ++tagTok;
        at(1000, () -> { if (my == tagTok) oTag.to = 0; });
    }
    public void fxTarget(Rect box) {
        if (mode == OFF || box == null) return;
        targetBox = new RectF(box); targetT0 = T;
        lean(box.exactCenterX(), box.exactCenterY());
    }
    /** 按键 / 打开 app：底部正中一枚键帽签。glyph = back / home / recents / notifications / enter / open。 */
    public void fxKey(String glyph, String label) {
        if (mode == OFF) return;
        kchipGlyph = glyph == null ? "back" : glyph;
        kchipLabel = label == null ? "" : (label.length() > 22 ? label.substring(0, 22) + "…" : label);
        kchipW = d(11) + d(19) + d(7) + tpChip.measureText(kchipLabel) + d(14);
        oKchip.to = 1;
        lean(W / 2, H);
        final int my = ++kchipTok;
        at(1050, () -> { if (my == kchipTok) oKchip.to = 0; });
    }
    /**
     * 要用户点头：灯转琥珀、不再呼吸；卡不压着 focus 里的东西。buttons 从左到右，最后一个是主键。
     * 用户点了第 i 个 → cb.onChoice(i)。
     */
    public void ask(String who, String tag, String q, String detail, String[] buttons, List<Rect> focus, ChoiceCb cb) {
        if (who != null && !who.isEmpty() && !who.equals(agent)) { agent = who; markBmp = null; }
        token++;
        if (mode == OFF) { at0 = new ShellAvoid.Place(ShellAvoid.TOP, ShellAvoid.KNOT, 0); mode = M_KNOT; setTargets(); snapPod(); }
        hdName = agentName(agent); hdTag = tag;
        btns = buttons; choiceCb = cb; picked = -1;
        int tw = Math.round(cardW() - d(36));
        qL = layout(q, tpQ, tw, 4, d(23));
        dL = detail == null || detail.isEmpty() ? null : layout(detail, tpD, tw, 3, d(20));
        wantH = d(52) + qL.getHeight() + (dL != null ? d(7) + dL.getHeight() : 0) + d(15) + d(42) + d(14);
        lockHot.clear();
        if (focus != null) for (Rect r : focus) lockHot.add(new RectF(r.left - d(8), r.top - d(8), r.right + d(8), r.bottom + d(8)));
        mode = M_CONFIRM; setMark(ST_NEED); setColor(COL_NEED, false); rSteady.to = 1; cfT0 = T;
        if (ringP() < 0.5f) ringGo(1, 500);
        fA.to = 0; f2A.to = 0;
        relayout();
    }
    private void choose(final int i) {
        if (mode != M_CONFIRM || picked >= 0) return;
        picked = i; oPress.to = 1;
        final ChoiceCb cb = choiceCb; choiceCb = null;
        at(170, () -> {
            oPress.to = 0; lockHot.clear();
            mode = taken ? M_BEAD : (armed ? M_KNOT : OFF);
            setMark(taken ? ST_RUN : ST_IDLE); setColor(COL_RUN, false); rSteady.to = 0;
            if (!taken) ringGo(0, 620);
            relayout();
            if (cb != null) cb.onChoice(i);
        });
    }
    /** 超时没人点：撤卡。 */
    public void dismissAsk() {
        if (mode != M_CONFIRM) return;
        choiceCb = null; lockHot.clear();
        mode = taken ? M_BEAD : (armed ? M_KNOT : OFF);
        setMark(taken ? ST_RUN : ST_IDLE); setColor(COL_RUN, false); rSteady.to = 0;
        if (!taken) ringGo(0, 620);
        relayout();
    }
    /** 待命时点了结 / 在话卡里点了回复：卡里留出输入位，宿主把输入条摆上去。reply=false 时是一行输入。 */
    public void openInput(boolean reply, String hint) {
        fieldHint = hint; typing = true; notice = ""; draft = "";
        if (!reply) {
            token++;
            if (mode == OFF) { at0 = new ShellAvoid.Place(ShellAvoid.TOP, ShellAvoid.KNOT, 0); setTargets(); snapPod(); }
            mode = M_INPUT; wantH = d(54); setMark(ST_IDLE);
            relayout();
        } else setTargets();
    }
    /** 用户正在打的字（宿主的输入框转来）：真正收键盘的那个小窗被话卡盖着，字和光标由这里画。 */
    public void setDraft(String text) { draft = text == null ? "" : text; kick(); }
    /** 输入条收起（发出去了 / 取消了）：一行输入的那种直接收回结。 */
    public void closeInput() {
        typing = false;
        if (mode == M_INPUT) { mode = taken ? M_BEAD : (armed ? M_KNOT : OFF); relayout(); }
        else setTargets();
    }
    /** 回复送出的结果：err 为 null = 送到了（卡收回成珠，等模型接话）；否则把原因写在回复位上。 */
    public void replyResult(String err) {
        if (err == null) { token++; mode = M_BEAD; setMark(ST_RUN); relayout(); final int my = token; at(6000, () -> { if (my == token && mode == M_BEAD && !taken) { mode = armed ? M_KNOT : OFF; setMark(ST_IDLE); relayout(); } }); }
        else { notice = err; kick(); }
    }
    /** 用户叫停（音量键 / 停止键）：灯立刻收回，卡里写「已停止」。 */
    public void halted() {
        final int my = ++token;
        hot.clear(); lockHot.clear(); swipe = null; longT0 = -1; targetBox = null; restoreTok++; choiceCb = null;
        if (mode == OFF) return;
        setSay(L.t(getContext(), "已停止", "Stopped"), false);
        for (int i = 0; i < lineT0.length; i++) lineT0[i] = T;
        wantH = d(52);
        mode = M_STOPPED; setMark(ST_IDLE); setColor(COL_RUN, false); ringGo(0, 380); rSteady.to = 0;
        taken = false; typing = false;
        fA.to = 0; f2A.to = 0; oKchip.to = 0; oTag.to = 0;
        relayout();
        at(1500, () -> { if (my == token) { mode = armed ? M_KNOT : OFF; relayout(); } });
    }
    /** 键盘上沿（屏幕像素，没有键盘传 null）与正在输入的框：底边停靠位改成键盘上沿，输入框算禁区。 */
    public void setIme(Rect ime, Rect focus) {
        imeTop = ime != null && ime.height() > d(80) ? ime.top : -1;
        focusHot = imeTop > 0 && focus != null && !typing ? new RectF(focus.left - d(8), focus.top - d(12), focus.right + d(8), focus.bottom + d(12)) : null;
        if (mode != OFF) relayout();
    }
    /** 截图那一下外壳整个不画（截图是合成屏，会带上外壳）；回来时四角取景一闪、灯带眨一下。 */
    public void setCapturing(boolean on) {
        if (capturing == on) return;
        capturing = on;
        if (!on && ringP() > 0.05f) shotT0 = T;
        lastReal = 0;
        invalidate();
    }
    /** 我们自己发手势的那一小段：触层收成 1×1，注入的手势才不会落回自己身上。 */
    public void setGuard(boolean on) { guard = on; emitTouch(); }
    public void userTouch(float x, float y) { ripple(x, y, true); }

    // ———————————————————————— 触摸 ————————————————————————
    private boolean touchable() { return !guard && mode != OFF && oPod.to > 0 && (at0.tier != ShellAvoid.KNOT || armed); }
    private void emitTouch() {
        if (host == null || W <= 0) return;
        if (!touchable()) { host.onTouchRegion(0, 0, 1, 1); return; }
        if (at0.tier == ShellAvoid.KNOT) {
            ShellAvoid.Env e = env();
            // 结在状态栏里，那一片的触摸常被系统截走：热区从摄像头孔一直延到结下面一截
            float top = hasCut ? cutTop : 0, bot = e.knotY + e.knotH + d(30);
            host.onTouchRegion(Math.round(e.knotCx - d(34)), Math.round(top), Math.round(d(68)), Math.round(bot - top));
            return;
        }
        RectF r = podTarget();
        float pad = at0.tier == ShellAvoid.BEAD ? d(6) : 0;
        host.onTouchRegion(Math.round(r.left - pad), Math.round(r.top - pad), Math.round(r.width() + pad * 2), Math.round(r.height() + pad * 2));
    }
    private void emitInputBox() {
        if (host == null) return;
        boolean show = typing && (mode == M_INPUT || mode == M_DONE) && open();
        RectF r = podTarget();
        float fx, fy, fw;
        if (mode == M_INPUT) { fx = r.left + d(50) + d(15); fy = r.top + (r.height() - d(38)) / 2; fw = r.width() - d(50) - d(15) - d(9) - d(38) - d(8) - d(15); }
        else { fx = r.left + d(12) + d(15); fy = r.bottom - d(48); fw = r.width() - d(12) - d(15) - d(9) - d(38) - d(8) - d(15); }
        host.onInputBox(Math.round(fx), Math.round(fy), Math.round(fw), Math.round(d(38)), show);
    }
    private float downX, downY; private long downAt, lastTapAt; private boolean pulled;
    /** 宿主触层转来的触摸；winX/winY = 触层窗口原点（屏幕坐标），转成本视图坐标再判断点到了什么。 */
    public boolean handleTouch(MotionEvent e, int winX, int winY) {
        if (e.getActionMasked() == MotionEvent.ACTION_OUTSIDE) { if (host != null) host.onOutsideTouch(); return false; }
        float x = e.getX() + winX, y = e.getY() + winY;
        switch (e.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                downX = x; downY = y; downAt = SystemClock.uptimeMillis(); pulled = false;
                return true;
            case MotionEvent.ACTION_MOVE:
                // 下拉在手指还没抬起时就触发：手指一拉出小小的触层，系统会发 CANCEL，等不到 UP
                if (!pulled && at0.tier == ShellAvoid.KNOT && armed && y - downY > d(14)) { pulled = true; host.onAsk(false); }
                if (!pulled && mode == M_DONE && downY - y > d(24)) { pulled = true; dismissDone(); }
                return true;
            case MotionEvent.ACTION_UP:
                if (pulled) return true;
                if (Math.hypot(x - downX, y - downY) < d(14) && SystemClock.uptimeMillis() - downAt < 600) tapAt(x, y);
                return true;
            default: return true;
        }
    }
    private void dismissDone() { token++; mode = taken ? M_BEAD : (armed ? M_KNOT : OFF); setMark(taken ? ST_RUN : ST_IDLE); relayout(); }
    private void tapAt(float x, float y) {
        RectF r = podTarget();
        if (at0.tier == ShellAvoid.KNOT) {
            // 连点五下 = 卸载；单点（等 0.36 秒确认不是连点）= 下指令
            long now = SystemClock.uptimeMillis();
            tapSeq = now - lastTapAt < 360 ? tapSeq + 1 : 1;
            lastTapAt = now;
            if (tapSeq >= 5) { tapSeq = 0; host.onUnmount(); return; }
            final int seq = tapSeq; final long at1 = now;
            postDelayed(() -> { if (tapSeq == seq && lastTapAt == at1 && seq == 1 && armed && at0.tier == ShellAvoid.KNOT) host.onAsk(false); }, 380);
            return;
        }
        if (mode == M_BEAD) {
            if (lastSaid.isEmpty()) return;
            // 点珠子：把刚才那句话再打开
            final int my = ++token;
            setSay(lastSaid, false);
            for (int i = 0; i < lineT0.length; i++) lineT0[i] = T + 200;
            wantH = Math.max(d(52), sayH() + d(30));
            mode = M_SAY; relayout();
            at(3600, () -> { if (my == token && mode == M_SAY) { mode = taken ? M_BEAD : (armed ? M_KNOT : OFF); relayout(); } });
            return;
        }
        if (mode == M_SAY) {
            if (Math.hypot(x - (r.right - d(24)), y - (r.top + Math.min(r.height(), d(52)) / 2)) < d(24)) host.onStop();
            return;
        }
        if (mode == M_CONFIRM) {
            float by = r.bottom - d(14) - d(42), bx = r.left + d(14), bw = (r.width() - d(28) - d(10) * (btns.length - 1)) / Math.max(1, btns.length);
            if (y < by - d(6) || y > by + d(48)) return;
            for (int i = 0; i < btns.length; i++) { float l = bx + i * (bw + d(10)); if (x >= l - d(5) && x <= l + bw + d(5)) { choose(i); return; } }
            return;
        }
        if (mode == M_DONE) {
            float ry = r.bottom - d(48);
            if (y < ry - d(4)) return;
            if (x > r.right - d(9) - d(38) - d(6)) { if (typing) host.onSend(); else host.onOpenSession(); }
            else host.onAsk(true);
            return;
        }
        if (mode == M_INPUT && x > r.right - d(9) - d(38) - d(6)) host.onSend();
    }

    // ———————————————————————— 推进 ————————————————————————
    private void kick() { postInvalidateOnAnimation(); }
    private boolean advance() {
        long now = SystemClock.uptimeMillis();
        if (lastReal == 0) lastReal = now;
        double dt = Math.min(120, now - lastReal);
        lastReal = now;
        acc += dt;
        boolean moving = false;
        while (acc >= STEP) {
            acc -= STEP; T += STEP;
            while (!queue.isEmpty() && queue.get(0).t <= T + 1e-6) queue.remove(0).r.run();
            float h = (float) (STEP / 1000);
            for (int i = 0; i < springs.size(); i++) moving |= springs.get(i).step(h);
            // 往动作那一侧偏的角度：沿最短的那边转过去
            float dd = biasGoal - biasAng;
            dd = (float) Math.atan2(Math.sin(dd), Math.cos(dd));
            biasAng += dd * (1 - (float) Math.exp(-h * 9));
            if (st == ST_RUN) ringAng = (ringAng + h * 240) % 360;
            if (swipe != null) {
                float u = easeSine((float) ((T - swipe.t0) / swipe.ms));
                float x = lerp(swipe.x1, swipe.x2, u), y = lerp(swipe.y1, swipe.y2, u);
                fX.snap(x); fY.snap(y);
                pushTrail(trail, x, y);
                if (swipe.two) { float bx = lerp(swipe.bx1, swipe.bx2, u), by = lerp(swipe.by1, swipe.by2, u); f2X.snap(bx); f2Y.snap(by); pushTrail(trail2, bx, by); }
            }
            trimTrail(trail); trimTrail(trail2);
        }
        // 停表后的第一帧时间差是 0、一步都没走：这时要看弹簧是不是还没到位，不能看「这一帧走没走」
        if (!moving) for (int i = 0; i < springs.size(); i++) { Sp s = springs.get(i); if (s.x != s.to || s.v != 0) { moving = true; break; } }
        return moving;
    }
    private void pushTrail(List<Tr> tr, float x, float y) {
        if (tr.isEmpty() || T - tr.get(tr.size() - 1).t >= 8) { Tr p = new Tr(); p.x = x; p.y = y; p.t = T; tr.add(p); }
    }
    private void trimTrail(List<Tr> tr) { while (!tr.isEmpty() && T - tr.get(0).t > 240) tr.remove(0); }

    @Override protected void onDraw(Canvas c) {
        if (W <= 0) return;
        boolean moving = advance();
        if (capturing) return;
        try {
            drawRing(c);
            drawPod(c);
            drawChips(c);
            drawFx(c);
        } catch (Throwable ignored) {}
        // 还有东西在动就全速；只剩灯带呼吸和标志的环在转，每秒三十帧够了；有排着的事件就到点再醒；否则停表
        boolean fx = !ripples.isEmpty() || !trail.isEmpty() || !trail2.isEmpty() || swipe != null || longT0 >= 0 || targetBox != null
                || shotT0 >= 0 || pulseT0 >= 0 || T < ringT0 + ringDur || revealing() || (prevT0 >= 0);
        if (moving || fx) postInvalidateOnAnimation();
        else if (ringP() > 0.01f || (st == ST_RUN && oPod.x > 0.01f && oMark.x > 0.01f) || mode == M_CONFIRM) postInvalidateDelayed(33);
        else if (typing) postInvalidateDelayed(120);   // 光标在闪
        else if (!queue.isEmpty()) postInvalidateDelayed((long) Math.max(16, Math.min(500, queue.get(0).t - T)));
        else lastReal = 0;
    }
    private boolean revealing() {
        if (sayL == null || oText.x < 0.01f) return false;
        for (int i = 0; i < linesShown; i++) if (T < lineT0[i] + 240) return true;
        return false;
    }

    // ———————————————————————— 画：话卡 ————————————————————————
    private void drawPod(Canvas c) {
        float op = oPod.x;
        if (op <= 0.004f) return;
        float hint = oHint.x;
        float x = Px.x, y = Py.x, w = Math.max(d(4), Pw.x), h = Math.max(d(3), Ph.x);
        float kn = oKnot.x;
        if (kn > 0.5f && hint > 0.01f) { float gw = w * 0.6f * hint, gh = h * 0.8f * hint; x -= gw / 2; w += gw; h += gh; }
        float rad = Math.min(Pr.x + (kn > 0.5f ? hint * d(2) : 0), h / 2);
        rf.set(x, y, x + w, y + h);
        int sv = c.saveLayerAlpha(x - d(40), y - d(30), x + w + d(40), y + h + d(60), Math.round(255 * clamp(op)));
        // 底：结是一小段朱色的光；珠 / 卡是象牙或墨的实底（盖在别的 app 上，取不到底下的画面，做不出玻璃）
        if (kn < 0.999f) {
            pPod.setColor(podBg()); pPod.setAlpha(Math.round(255 * (1 - kn)));
            pPod.setShadowLayer(d(14), 0, d(6), Color.argb(Math.round((dark() ? 150 : 70) * (1 - kn)), 0, 0, 0));
            c.drawRoundRect(rf, rad, rad, pPod);
            pPod.clearShadowLayer();
            pStroke.setStrokeWidth(d(1)); pStroke.setColor(dark() ? Color.argb(Math.round(26 * (1 - kn)), 255, 255, 255) : Color.argb(Math.round(18 * (1 - kn)), 0, 0, 0));
            c.drawRoundRect(rf, rad, rad, pStroke);
        }
        if (kn > 0.004f) {
            float kw = d(46) * (1 + 0.6f * hint), kh = d(5) * (1 + 0.8f * hint), kx = x + w / 2 - kw / 2;
            pFill.setColor(liveA(kn)); pFill.setShadowLayer(d(6) + hint * d(6), 0, 0, liveA(0.55f * kn));
            c.drawRoundRect(kx, y, kx + kw, y + kh, kh / 2, kh / 2, pFill);
            pFill.clearShadowLayer();
        }
        int clip = c.save();
        tmpPath.reset(); tmpPath.addRoundRect(rf, rad, rad, Path.Direction.CW);
        c.clipPath(tmpPath);
        float rowH = Math.min(h, d(52));
        // 珠子长成卡时标志要从正中走到左边：字等它让开才显出来（收回时不管，字自己先淡掉）
        float gate = open() ? clamp(1 - (Math.abs(mX.x - mX.to) - d(6)) / d(40)) : 1;
        drawMark(c, mX.x, y + Math.max(0, (rowH - d(34)) / 2), oMark.x);
        float top = y + Math.max(0, (rowH - d(22)) / 2);
        // 话
        float ta = oText.x * gate;
        if (ta > 0.01f || prevT0 >= 0) {
            int cs = c.save();
            float clipB = y + h - d(8) - (mode == M_DONE ? d(50) * oRp.x : 0);
            c.clipRect(x, y, x + w, Math.max(top, clipB));
            c.translate(x + d(52), top);
            if (prevT0 >= 0 && prevL != null) {
                float u = (float) ((T - prevT0) / 200);
                if (u >= 1) { prevT0 = -1; prevL = null; }
                else { c.save(); c.translate(0, -u * d(7)); tpSay.setColor(inkA((1 - u) * oText.x)); prevL.draw(c); c.restore(); }
            }
            if (sayL != null) {
                int n = Math.min(sayL.getLineCount(), lineT0.length);
                for (int i = 0; i < n; i++) {
                    float a = clamp((float) ((T - lineT0[i]) / 220)) * ta;
                    if (a <= 0.004f) continue;
                    int ls = c.save();
                    c.clipRect(0, sayL.getLineTop(i), sayL.getWidth(), sayL.getLineBottom(i));
                    c.translate(0, (1 - clamp((float) ((T - lineT0[i]) / 220))) * d(4));
                    tpSay.setColor(inkA((mode == M_STOPPED ? 0.56f : 1f) * a));
                    sayL.draw(c);
                    c.restoreToCount(ls);
                }
            }
            c.restoreToCount(cs);
        }
        // 停止键：等卡宽基本到位才显出来（不跟着右边缘一路滑过去）
        float sa = oStop.x * clamp((w - (cardW() - d(40))) / d(40));
        if (sa > 0.01f) {
            float cx = x + w - d(24), cy = y + rowH / 2, s = 0.7f + 0.3f * oStop.x;
            pFill.setColor(inkA(0.08f * sa)); c.drawCircle(cx, cy, d(15) * s, pFill);
            pFill.setColor(liveA(sa)); c.drawRoundRect(cx - d(5) * s, cy - d(5) * s, cx + d(5) * s, cy + d(5) * s, d(2.8f), d(2.8f), pFill);
        }
        if (oCf.x * gate > 0.01f) drawConfirm(c, x, y, w, h, oCf.x * gate);
        if (oRp.x > 0.01f) drawReplyRow(c, x, y, w, h, oRp.x * (mode == M_INPUT ? gate : 1));
        c.restoreToCount(clip);
        c.restoreToCount(sv);
    }
    private void drawMark(Canvas c, float x, float y, float a) {
        if (a <= 0.01f) return;
        float S = d(34), cx = x + S / 2, cy = y + S / 2;
        String key = agent + (dark() ? "/d" : "/l");
        if (markBmp == null || !key.equals(markKey)) {
            markKey = key;
            int id = "codex".equals(agent) ? (dark() ? R.drawable.shell_mark_codex_light : R.drawable.shell_mark_codex_dark)
                    : "agy".equals(agent) ? R.drawable.shell_mark_agy
                    : "dimensio".equals(agent) ? (dark() ? R.drawable.shell_mark_dimensio_light : R.drawable.shell_mark_dimensio_dark)
                    : R.drawable.shell_mark_claude;
            try { markBmp = BitmapFactory.decodeResource(getResources(), id); } catch (Throwable t) { markBmp = null; }
        }
        if (markBmp != null) {
            float g = S * ("agy".equals(agent) ? 0.50f : "claude".equals(agent) || agent.isEmpty() ? 0.58f : 0.54f) / 2;
            pBmp.setAlpha(Math.round(255 * a));
            rf.set(cx - g, cy - g, cx + g, cy + g);
            c.drawBitmap(markBmp, null, rf, pBmp);
        }
        float dash = mDash.x;
        if (dash > 0.3f && mA.x > 0.01f) {
            pStroke.setStrokeWidth(d(2)); pStroke.setStrokeCap(Paint.Cap.ROUND);
            pStroke.setColor(Color.argb(Math.round(255 * mA.x * a), Math.round(mR.x), Math.round(mG.x), Math.round(mB.x)));
            float r = d(15.4f);
            rf.set(cx - r, cy - r, cx + r, cy + r);
            c.drawArc(rf, ringAng - 90, 360 * dash / 100, false, pStroke);
            pStroke.setStrokeCap(Paint.Cap.BUTT);
        }
    }
    private void drawConfirm(Canvas c, float x, float y, float w, float h, float a) {
        // 卡头：谁在请求 + 「待确认」
        tpHd.setColor(inkA(a));
        float hx = x + d(52), base = y + d(26) - (tpHd.ascent() + tpHd.descent()) / 2;
        c.drawText(hdName, hx, base, tpHd);
        int[] need = dark() ? new int[] { 236, 193, 90 } : new int[] { 150, 104, 11 };
        tpHd.setColor(Color.argb(Math.round(255 * a), need[0], need[1], need[2]));
        c.drawText(hdTag, hx + tpHd.measureText(hdName) + d(8), base, tpHd);
        float ty = y + d(52);
        if (qL != null) { c.save(); c.translate(x + d(18), ty); tpQ.setColor(inkA(a)); qL.draw(c); c.restore(); ty += qL.getHeight(); }
        if (dL != null) { ty += d(7); c.save(); c.translate(x + d(18), ty); tpD.setColor(inkA(0.56f * a)); dL.draw(c); c.restore(); }
        int n = Math.max(1, btns.length);
        float by = y + wantH - d(14) - d(42), bx = x + d(14), bw = (cardW() - d(28) - d(10) * (n - 1)) / n;
        for (int i = 0; i < btns.length; i++) {
            float l = bx + i * (bw + d(10));
            boolean pri = i == btns.length - 1;
            float press = picked == i ? oPress.x : 0;
            pFill.setColor(pri ? priBg() : inkA(0.1f)); if (pri) pFill.setAlpha(Math.round(255 * a)); else pFill.setAlpha(Math.round(pFill.getAlpha() * a));
            rf.set(l, by, l + bw, by + d(42));
            c.drawRoundRect(rf, d(21), d(21), pFill);
            if (press > 0.01f) { pFill.setColor(Color.argb(Math.round(40 * press), 0, 0, 0)); c.drawRoundRect(rf, d(21), d(21), pFill); }
            tpBtn.setColor(pri ? priInk() : inkA(1)); tpBtn.setAlpha(Math.round(255 * a));
            String label = TextUtils.ellipsize(btns[i], tpBtn, bw - d(12), TextUtils.TruncateAt.END).toString();
            c.drawText(label, l + bw / 2, by + d(21) - (tpBtn.ascent() + tpBtn.descent()) / 2, tpBtn);
        }
        // 卡底一条细线：剩余等待时间（120 秒）
        float left = clamp(1 - (float) ((T - cfT0) / 120000));
        pFill.setColor(inkA(0.3f * a));
        c.drawRoundRect(x + d(18), y + wantH - d(6), x + d(18) + (cardW() - d(36)) * left, y + wantH - d(4.5f), d(1), d(1), pFill);
    }
    private void drawReplyRow(Canvas c, float x, float y, float w, float h, float a) {
        boolean solo = mode == M_INPUT;
        float fy = solo ? y + (h - d(38)) / 2 : y + h - d(48);
        float fl = x + (solo ? d(50) : d(12)), fr = x + cardW() - d(9) - d(38) - d(8);
        pFill.setColor(inkA(0.07f * a));
        rf.set(fl, fy, fr, fy + d(38));
        c.drawRoundRect(rf, d(19), d(19), pFill);
        float tb = fy + d(19) - (tpSay.ascent() + tpSay.descent()) / 2, tl = fl + d(15), tw = fr - fl - d(30);
        if (typing && !draft.isEmpty()) {
            // 太长就只留尾巴：正在打的那一头要看得见
            String shown = TextUtils.ellipsize(draft, tpSay, tw - d(4), TextUtils.TruncateAt.START).toString();
            tpSay.setColor(inkA(a));
            c.drawText(shown, tl, tb, tpSay);
            if (T % 1000 < 520) { float cxr = tl + tpSay.measureText(shown) + d(1.5f); pFill.setColor(liveA(a)); c.drawRect(cxr, fy + d(10), cxr + d(1.5f), fy + d(28), pFill); }
        } else {
            boolean warn = !notice.isEmpty();
            tpSay.setColor(warn ? Color.argb(Math.round(255 * a), col(COL_ERR)[0], col(COL_ERR)[1], col(COL_ERR)[2]) : inkA(0.3f * a));
            c.drawText(TextUtils.ellipsize(warn ? notice : fieldHint, tpSay, tw, TextUtils.TruncateAt.END).toString(), tl, tb, tpSay);
            if (typing && T % 1000 < 520) { pFill.setColor(liveA(a)); c.drawRect(tl - d(2.5f), fy + d(10), tl - d(1), fy + d(28), pFill); }
        }
        float cx = x + cardW() - d(9) - d(19), cy = fy + d(19);
        boolean send = typing || solo;
        pFill.setColor(send ? priBg() : inkA(0.07f)); pFill.setAlpha(Math.round((send ? 255 : pFill.getAlpha()) * a));
        c.drawCircle(cx, cy, d(19), pFill);
        pStroke.setStrokeCap(Paint.Cap.ROUND); pStroke.setStrokeJoin(Paint.Join.ROUND);
        if (send) {
            pStroke.setColor(priInk()); pStroke.setAlpha(Math.round(255 * a)); pStroke.setStrokeWidth(d(2));
            c.drawLine(cx, cy + d(6.5f), cx, cy - d(6), pStroke);
            tmpPath.reset(); tmpPath.moveTo(cx - d(5.5f), cy - d(0.5f)); tmpPath.lineTo(cx, cy - d(6)); tmpPath.lineTo(cx + d(5.5f), cy - d(0.5f));
            c.drawPath(tmpPath, pStroke);
        } else {
            // 月桥：一道拱、一条水面、一道倒影——回到 bridge 里的这个会话
            float r = d(6.4f);
            rf.set(cx - r, cy - r + d(0.2f), cx + r, cy + r + d(0.2f));
            pStroke.setColor(inkA(0.56f * a)); pStroke.setStrokeWidth(d(2.3f));
            c.drawArc(rf, 180, 180, false, pStroke);
            pStroke.setColor(inkA(0.56f * 0.3f * a));
            c.drawArc(rf, 0, 180, false, pStroke);
            pStroke.setColor(inkA(0.56f * a)); pStroke.setStrokeWidth(d(1.5f));
            c.drawLine(cx - d(9.2f), cy + d(0.2f), cx + d(9.2f), cy + d(0.2f), pStroke);
        }
        pStroke.setStrokeCap(Paint.Cap.BUTT); pStroke.setStrokeJoin(Paint.Join.MITER);
    }

    // ———————————————————————— 画：键帽签、键盘小签 ————————————————————————
    private void drawChips(Canvas c) {
        float a = oKchip.x;
        if (a > 0.01f) {
            RectF pr = podTarget();
            float base = (imeTop > 0 ? imeTop : H - nbH) - d(14) - d(34);
            float y = (at0.dock == ShellAvoid.BOTTOM && at0.tier != ShellAvoid.KNOT ? Math.min(base, pr.top - d(10) - d(34)) : base) + (1 - a) * d(6);
            float x = (W - kchipW) / 2;
            rf.set(x, y, x + kchipW, y + d(34));
            pPod.setColor(podBg()); pPod.setAlpha(Math.round(255 * a));
            pPod.setShadowLayer(d(10), 0, d(4), Color.argb(Math.round(80 * a), 0, 0, 0));
            c.drawRoundRect(rf, d(17), d(17), pPod);
            pPod.clearShadowLayer();
            pStroke.setStrokeWidth(d(1)); pStroke.setColor(dark() ? Color.argb(Math.round(26 * a), 255, 255, 255) : Color.argb(Math.round(18 * a), 0, 0, 0));
            c.drawRoundRect(rf, d(17), d(17), pStroke);
            drawGlyph(c, kchipGlyph, x + d(11), y + d(7.5f), d(19), liveA(a));
            tpChip.setColor(inkA(a));
            c.drawText(kchipLabel, x + d(11) + d(19) + d(7), y + d(17) - (tpChip.ascent() + tpChip.descent()) / 2, tpChip);
        }
        a = oTag.x;
        if (a > 0.01f) {
            float s = 0.6f + 0.4f * a, w = d(27) * s, h = d(22) * s;
            rf.set(tagX, tagY, tagX + w, tagY + h);
            pFill.setColor(liveA(a)); pFill.setShadowLayer(d(5), 0, d(2), Color.argb(Math.round(90 * a), 0, 0, 0));
            c.drawRoundRect(rf, d(8) * s, d(8) * s, pFill);
            pFill.clearShadowLayer();
            drawGlyph(c, "keyboard", tagX + d(6) * s, tagY + d(3.5f) * s, d(15) * s, Color.argb(Math.round(255 * a), 255, 255, 255));
        }
    }
    /** 24 格里的线稿小图形。 */
    private void drawGlyph(Canvas c, String g, float x, float y, float size, int color) {
        float u = size / 24f;
        pStroke.setColor(color); pStroke.setStrokeWidth(Math.max(d(1.3f), 1.9f * u)); pStroke.setStrokeCap(Paint.Cap.ROUND); pStroke.setStrokeJoin(Paint.Join.ROUND);
        Path p = tmpPath; p.reset();
        switch (g) {
            case "home": c.drawCircle(x + 12 * u, y + 12 * u, 6.4f * u, pStroke); break;
            case "recents": c.drawRoundRect(x + 7 * u, y + 7 * u, x + 17 * u, y + 17 * u, 1.6f * u, 1.6f * u, pStroke); break;
            case "notifications": p.moveTo(x + 6 * u, y + 7 * u); p.lineTo(x + 18 * u, y + 7 * u); p.moveTo(x + 8 * u, y + 12 * u); p.lineTo(x + 12 * u, y + 16.5f * u); p.lineTo(x + 16 * u, y + 12 * u); c.drawPath(p, pStroke); break;
            case "enter": p.moveTo(x + 18 * u, y + 6.5f * u); p.lineTo(x + 18 * u, y + 11.7f * u); p.quadTo(x + 18 * u, y + 13.7f * u, x + 16 * u, y + 13.7f * u); p.lineTo(x + 7 * u, y + 13.7f * u);
                p.moveTo(x + 10.2f * u, y + 10.2f * u); p.lineTo(x + 6.6f * u, y + 13.7f * u); p.lineTo(x + 10.2f * u, y + 17.2f * u); c.drawPath(p, pStroke); break;
            case "open": p.moveTo(x + 8 * u, y + 16 * u); p.lineTo(x + 16.5f * u, y + 7.5f * u); p.moveTo(x + 9.5f * u, y + 7.5f * u); p.lineTo(x + 16.5f * u, y + 7.5f * u); p.lineTo(x + 16.5f * u, y + 14.5f * u); c.drawPath(p, pStroke); break;
            case "keyboard": c.drawRoundRect(x + 2.2f * u, y + 5.2f * u, x + 21.8f * u, y + 18.8f * u, 3.3f * u, 3.3f * u, pStroke);
                p.moveTo(x + 7.5f * u, y + 14.2f * u); p.lineTo(x + 16.5f * u, y + 14.2f * u); c.drawPath(p, pStroke);
                for (float kx : new float[] { 6.7f, 10.2f, 13.8f, 17.3f }) c.drawPoint(x + kx * u, y + 9.7f * u, pStroke);
                break;
            default: p.moveTo(x + 14.5f * u, y + 5.5f * u); p.lineTo(x + 8 * u, y + 12 * u); p.lineTo(x + 14.5f * u, y + 18.5f * u); c.drawPath(p, pStroke);
        }
        pStroke.setStrokeCap(Paint.Cap.BUTT); pStroke.setStrokeJoin(Paint.Join.MITER);
    }

    // ———————————————————————— 画：指尖、涟漪、拖尾、目标框、取景角 ————————————————————————
    private void drawFx(Canvas c) {
        int[] run = col(COL_RUN);
        // 目标框：按编号点、输入时先框出那一块
        if (targetBox != null) {
            float u = (float) (T - targetT0);
            if (u > 1000) targetBox = null;
            else {
                float al = u < 110 ? u / 110 : u < 680 ? 1 : 1 - (u - 680) / 320, g = d(3) + (1 - easeOut(u / 200)) * d(5);
                rf.set(targetBox.left - g, targetBox.top - g, targetBox.right + g, targetBox.bottom + g);
                pStroke.setStrokeWidth(d(7)); pStroke.setColor(Color.argb(Math.round(255 * 0.16f * al), run[0], run[1], run[2]));
                c.drawRoundRect(rf, d(11), d(11), pStroke);
                pStroke.setStrokeWidth(d(1.7f)); pStroke.setColor(Color.argb(Math.round(255 * 0.95f * al), run[0], run[1], run[2]));
                c.drawRoundRect(rf, d(11), d(11), pStroke);
            }
        }
        drawTrail(c, trail, fA.x, run);
        drawTrail(c, trail2, f2A.x, run);
        for (int i = ripples.size() - 1; i >= 0; i--) {
            Rip r = ripples.get(i);
            float u = (float) ((T - r.t0) / 520);
            if (u >= 1) { ripples.remove(i); continue; }
            float e = easeOut(u);
            int[] base = r.user ? col(COL_INK) : run;
            pStroke.setStrokeWidth(d(2.4f) * (1 - u) + d(0.6f));
            pStroke.setColor(Color.argb(Math.round(255 * 0.8f * (1 - u)), base[0], base[1], base[2]));
            c.drawCircle(r.x, r.y, lerp(d(11), d(38), e), pStroke);
            if (r.user) { pFill.setColor(Color.argb(Math.round(255 * 0.16f * (1 - u)), base[0], base[1], base[2])); c.drawCircle(r.x, r.y, d(13), pFill); }
        }
        drawFinger(c, fX.x, fY.x, fS.x, fA.x, run, true);
        drawFinger(c, f2X.x, f2Y.x, fS.x, f2A.x, run, false);
        // 读屏：四个取景角
        if (shotT0 >= 0) {
            float u = (float) ((T - shotT0) / 620);
            if (u >= 1) shotT0 = -1;
            else {
                float al = u < 0.2f ? u / 0.2f : 1 - (u - 0.2f) / 0.8f, ins = d(20) - (1 - easeOut(u / 0.32f)) * d(8), L = d(9), R = Math.max(d(6), radius - ins);
                pStroke.setStrokeCap(Paint.Cap.ROUND); pStroke.setStrokeJoin(Paint.Join.ROUND);
                int cr = Math.round(rR.x), cg = Math.round(rG.x), cb = Math.round(rB.x);
                for (int pass = 0; pass < 2; pass++) {
                    pStroke.setStrokeWidth(pass == 0 ? d(3.8f) : d(1.9f));
                    pStroke.setColor(pass == 0 ? Color.argb(Math.round(255 * 0.16f * al), 0, 0, 0) : Color.argb(Math.round(255 * al), cr, cg, cb));
                    for (int k = 0; k < 4; k++) {
                        float sx = (k & 1) == 0 ? 1 : -1, sy = k < 2 ? 1 : -1;
                        float ox = sx > 0 ? ins : W - ins, oy = sy > 0 ? ins : H - ins;
                        tmpPath.reset();
                        tmpPath.moveTo(ox, oy + sy * (R + L)); tmpPath.lineTo(ox, oy + sy * R);
                        tmpPath.quadTo(ox, oy, ox + sx * R, oy);
                        tmpPath.lineTo(ox + sx * (R + L), oy);
                        c.drawPath(tmpPath, pStroke);
                    }
                }
                pStroke.setStrokeCap(Paint.Cap.BUTT); pStroke.setStrokeJoin(Paint.Join.MITER);
            }
        }
    }
    private void drawFinger(Canvas c, float x, float y, float s, float a, int[] run, boolean main) {
        if (a <= 0.01f) return;
        float R = d(11.5f) * s;
        pFill.setColor(Color.argb(Math.round(255 * 0.2f * a), run[0], run[1], run[2])); c.drawCircle(x, y, R, pFill);
        pStroke.setStrokeWidth(d(1.1f)); pStroke.setColor(Color.argb(Math.round(255 * 0.8f * a), 255, 255, 255)); c.drawCircle(x, y, R + d(1.7f), pStroke);
        pStroke.setStrokeWidth(d(2.2f)); pStroke.setColor(Color.argb(Math.round(255 * 0.96f * a), run[0], run[1], run[2])); c.drawCircle(x, y, R, pStroke);
        pFill.setColor(Color.argb(Math.round(255 * a), run[0], run[1], run[2])); c.drawCircle(x, y, d(2.2f), pFill);
        if (main && longT0 >= 0) {
            float u = clamp((float) ((T - longT0) / longMs));
            pStroke.setStrokeCap(Paint.Cap.ROUND); pStroke.setStrokeWidth(d(3));
            pStroke.setColor(Color.argb(46, run[0], run[1], run[2])); c.drawCircle(x, y, d(19), pStroke);
            pStroke.setColor(Color.argb(250, run[0], run[1], run[2]));
            rf.set(x - d(19), y - d(19), x + d(19), y + d(19));
            c.drawArc(rf, -90, 360 * u, false, pStroke);
            pStroke.setStrokeCap(Paint.Cap.BUTT);
        }
    }
    // 拖尾：一整条由粗到细的带子（两侧沿路径法线撑开），颜色从指尖往后淡到没有
    private void drawTrail(Canvas c, List<Tr> tr, float fa, int[] run) {
        int n = tr.size();
        if (n < 3) return;
        Tr head = tr.get(n - 1), tail = tr.get(0);
        Path p = tmpPath; p.reset();
        float[] rx = new float[n], ry = new float[n];
        for (int i = 0; i < n; i++) {
            Tr a = tr.get(Math.max(0, i - 1)), b = tr.get(Math.min(n - 1, i + 1)), m = tr.get(i);
            float nx = -(b.y - a.y), ny = b.x - a.x, len = (float) Math.hypot(nx, ny);
            if (len < 1e-3f) len = 1;
            nx /= len; ny /= len;
            float hw = lerp(d(7.5f), d(0.4f), clamp((float) ((T - m.t) / 240)));
            if (i == 0) p.moveTo(m.x + nx * hw, m.y + ny * hw); else p.lineTo(m.x + nx * hw, m.y + ny * hw);
            rx[i] = m.x - nx * hw; ry[i] = m.y - ny * hw;
        }
        for (int i = n - 1; i >= 0; i--) p.lineTo(rx[i], ry[i]);
        p.close();
        if (Math.hypot(head.x - tail.x, head.y - tail.y) < 1) return;
        pFill.setShader(new LinearGradient(head.x, head.y, tail.x, tail.y, Color.argb(Math.round(255 * 0.46f * fa), run[0], run[1], run[2]),
                Color.argb(0, run[0], run[1], run[2]), Shader.TileMode.CLAMP));
        pFill.setColor(Color.WHITE);
        c.drawPath(p, pFill);
        pFill.setShader(null);
    }

    // ———————————————————————— 小工具 ————————————————————————
    static String agentName(String a) {
        if ("codex".equals(a)) return "Codex";
        if ("agy".equals(a)) return "Antigravity";
        if ("dimensio".equals(a)) return "dimensio";
        return "Claude";
    }
    private static float clamp(float x) { return x < 0 ? 0 : x > 1 ? 1 : x; }
    private static double clamp(double x, double a, double b) { return x < a ? a : x > b ? b : x; }
    private static float lerp(float a, float b, float u) { return a + (b - a) * u; }
    private static float easeOut(float u) { u = clamp(u); return 1 - (1 - u) * (1 - u) * (1 - u); }
    private static float easeInOut(float u) { u = clamp(u); return u < 0.5f ? 4 * u * u * u : 1 - (float) Math.pow(-2 * u + 2, 3) / 2; }
    private static float easeSine(float u) { return 0.5f - 0.5f * (float) Math.cos(Math.PI * clamp(u)); }
    private static float angDist(float a, float b) { float d = a - b; return (float) Math.abs(Math.atan2(Math.sin(d), Math.cos(d))); }
}
