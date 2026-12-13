package com.claudebridge.app.vp;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Outline;
import android.graphics.Rect;
import android.graphics.RectF;
import android.os.Build;
import android.os.SystemClock;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Choreographer;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.SurfaceView;
import android.view.VelocityTracker;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewOutlineProvider;
import android.view.WindowInsets;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.TextView;

/**
 * 原生播放器的整块界面：盖在 WebView 上面的一层（同一个 Activity，所以能从卡片的矩形连续长出来、再缩回去）。
 * 一个盒子贯穿所有样子（卡片里 → 全屏 → 缩回卡片 / 下滑跟手），盒子的矩形、圆角、底色、背后压暗、画面矩形都读同一组弹簧
 * （样稿 sim.svelte.js 的 morphTo：位置 / 尺寸四个量各一根，其余共用一根，同一个帧回调里推进）。
 * 控件只在盒子停稳在全屏时出现，布局与显隐照抄样稿 Player.svelte（数值同网页 VideoPlayer 定案）。
 * 画面：SurfaceView（HDR 直通）+ 盖在上面的一张静帧（网页交过来的那一帧 / 海报）。
 * SurfaceView 的画面在窗口下面，透过它在窗口里挖的洞露出来；洞是在盒子的画布里挖的，会被盒子的圆角轮廓裁掉——
 * 所以形变途中画面照样跟着缩放平移（Android 7 起 SurfaceView 的位置与缩放和视图同步更新），铺满裁切、圆角都自动成立。
 * 静帧盖在洞上，原生第一帧出来时淡掉。
 */
final class VpView extends FrameLayout implements Backdrop.Sink {
    final VpController c;
    final float d;

    final View dim;
    final Box box;
    final FrameLayout pic;
    final SurfaceView surface;
    final ImageView still;
    final W.Scrim scrimT, scrimB;
    final W.TitlePill title;
    final W.Btn more, bL, bM, bR, rider, bCC, bGear, bPip, bLock, bFs;
    final W.Chip chipL, chipR;
    final W.Pill top;
    final W.Tag hint, resumeTag, lockTag;
    final W.Time time;
    final W.Rail rail;
    final TextView subs;
    final Sheet sheet;
    final Panes.Error err;
    final Panes.End end;
    final Backdrop backdrop;

    // —— 状态（控制器改，sync() 画出来）——
    float aspect = 16 / 9f;
    boolean rest, ctlOn, fs, pip, locked, scrubbing, lp2x, errOn, endOn, firstFrame;
    int insT, insB, insL, insR, cutT;
    boolean barsHidden;

    VpView(VpController ctl, Context ctx) {
        super(ctx);
        c = ctl;
        d = ctx.getResources().getDisplayMetrics().density;
        setClipChildren(false);
        setMotionEventSplittingEnabled(false);

        dim = new View(ctx);
        dim.setBackgroundColor(0xff000000);
        dim.setAlpha(0);
        addView(dim, new LayoutParams(-1, -1));

        box = new Box(ctx);
        addView(box, new LayoutParams(-1, -1));

        pic = new FrameLayout(ctx);
        surface = new SurfaceView(ctx);
        pic.addView(surface, new LayoutParams(-1, -1));
        still = new ImageView(ctx);
        still.setScaleType(ImageView.ScaleType.FIT_XY);
        pic.addView(still, new LayoutParams(-1, -1));
        box.addView(pic);

        backdrop = new Backdrop(surface, this);

        subs = new TextView(ctx);
        subs.setTextColor(0xffffffff);
        subs.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17);
        subs.setGravity(Gravity.CENTER);
        subs.setShadowLayer(3 * d, 0, d, 0xcc000000);
        subs.setBackgroundColor(0x80000000);
        subs.setPadding((int) (8 * d), (int) (2 * d), (int) (8 * d), (int) (3 * d));
        subs.setVisibility(GONE);
        box.addView(subs);

        scrimT = new W.Scrim(ctx, true); scrimB = new W.Scrim(ctx, false);
        scrimT.setAlpha(0); scrimB.setAlpha(0);
        box.addView(scrimT); box.addView(scrimB);

        title = new W.TitlePill(ctx); title.bd = backdrop; title.onBack = () -> c.back();
        more = new W.Btn(ctx, W.Btn.FROST, "more", 24, 2); more.bd = backdrop; more.onClick = () -> c.openMenu("more");
        box.addView(title); box.addView(more);

        bL = new W.Btn(ctx, W.Btn.FROST, "skipBack10", 36, 1.5f); bL.bd = backdrop; bL.onClick = () -> c.clusterSkip(-1);
        bM = new W.Btn(ctx, W.Btn.FROST, "play", 34, 1.6f); bM.bd = backdrop; bM.onClick = () -> c.togglePlay();
        bR = new W.Btn(ctx, W.Btn.FROST, "skipFwd10", 36, 1.5f); bR.bd = backdrop; bR.onClick = () -> c.clusterSkip(1);
        box.addView(bL); box.addView(bM); box.addView(bR);

        chipL = new W.Chip(ctx, true); chipR = new W.Chip(ctx, false);
        chipL.bd = backdrop; chipR.bd = backdrop;
        box.addView(chipL); box.addView(chipR);

        top = new W.Pill(ctx);
        hint = new W.Tag(ctx, true); hint.bd = backdrop; hint.onClick = () -> c.setQuality("smooth");
        resumeTag = new W.Tag(ctx, false); resumeTag.onClick = () -> c.doResume();
        lockTag = new W.Tag(ctx, false); lockTag.onClick = () -> c.unlock();
        box.addView(top); box.addView(hint); box.addView(resumeTag); box.addView(lockTag);

        time = new W.Time(ctx); time.onClick = () -> { time.remain = !time.remain; time.requestLayout(); time.invalidate(); c.armHide(); };
        rail = new W.Rail(ctx);
        bCC = new W.Btn(ctx, W.Btn.BAR, "subtitles", 24, 2); bCC.onClick = () -> c.openMenu("subs");
        bGear = new W.Btn(ctx, W.Btn.BAR, "settings", 24, 2); bGear.onClick = () -> c.openMenu("gear");
        bPip = new W.Btn(ctx, W.Btn.BAR, "pip", 24, 2); bPip.onClick = () -> c.enterPip();
        bLock = new W.Btn(ctx, W.Btn.BAR, "lock", 24, 2); bLock.onClick = () -> c.lock();
        bFs = new W.Btn(ctx, W.Btn.BAR, "fullscreen", 24, 2); bFs.onClick = () -> c.toggleFs();
        for (View v : new View[]{ time, rail, bCC, bGear, bPip, bLock, bFs }) box.addView(v);
        rail.listener = new W.Rail.L() {
            @Override public void begin(double t) { c.scrubBegin(); c.scrubTo(t); }
            @Override public void move(double t) { c.scrubTo(t); }
            @Override public void end(double t) { c.scrubEnd(t); }
        };

        err = new Panes.Error(ctx); err.setVisibility(GONE);
        end = new Panes.End(ctx); end.setVisibility(GONE);
        box.addView(err); box.addView(end);
        err.bringToFront(); end.bringToFront();
        title.bringToFront(); more.bringToFront();

        rider = new W.Btn(ctx, W.Btn.FROST, "play", 30, 1.6f);
        rider.clickable = false;
        rider.setVisibility(GONE);
        box.addView(rider);

        sheet = new Sheet(ctx);
        box.addView(sheet);

        for (View v : new View[]{ title, more, bL, bM, bR, chipL, chipR, top, hint, resumeTag, lockTag, time, rail, bCC, bGear, bPip, bLock, bFs })
            { v.setAlpha(0); v.setVisibility(INVISIBLE); }
        setVisibility(GONE);
    }

    float dp(float v) { return v * d; }
    boolean land() { return getWidth() > getHeight(); }

    // ———————————————— 系统栏 / 挖孔 ————————————————
    @Override public WindowInsets onApplyWindowInsets(WindowInsets in) {
        if (Build.VERSION.SDK_INT >= 30) {
            android.graphics.Insets v = in.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
            insT = v.top; insB = v.bottom; insL = v.left; insR = v.right;
            android.graphics.Insets cut = in.getInsets(WindowInsets.Type.displayCutout());
            cutT = cut.top;
        } else {
            insT = in.getSystemWindowInsetTop(); insB = in.getSystemWindowInsetBottom(); insL = in.getSystemWindowInsetLeft(); insR = in.getSystemWindowInsetRight();
            cutT = 0;
            if (Build.VERSION.SDK_INT >= 28 && in.getDisplayCutout() != null) cutT = in.getDisplayCutout().getSafeInsetTop();
        }
        box.requestLayout();
        return super.onApplyWindowInsets(in);
    }

    // ———————————————— 盒子：圆角裁切 + 底色；控件都排在它里面 ————————————————
    final class Box extends FrameLayout {
        final RectF r = new RectF();
        float rad, bg = 1;
        Box(Context ctx) {
            super(ctx);
            setWillNotDraw(false);
            setClipChildren(true);
            setClipToOutline(true);
            setOutlineProvider(new ViewOutlineProvider() {
                @Override public void getOutline(View v, Outline o) {
                    Rect rr = new Rect(Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom));
                    if (rr.isEmpty()) rr.set(0, 0, 1, 1);
                    o.setRoundRect(rr, rad);
                }
            });
        }
        void set(double x, double y, double w, double h, double rr, double bgA) {
            r.set((float) x, (float) y, (float) (x + w), (float) (y + h));
            rad = (float) rr; bg = (float) bgA;
            invalidateOutline();
            invalidate();
        }
        @Override protected void onDraw(Canvas cv) {
            if (bg > 0.001f) cv.drawColor(Backdrop.argb(bg, 0, 0, 0));
        }
        @Override public boolean onTouchEvent(MotionEvent e) { return stageTouch(e); }

        @Override protected void onMeasure(int ws, int hs) {
            int w = MeasureSpec.getSize(ws), h = MeasureSpec.getSize(hs);
            setMeasuredDimension(w, h);
            sheet.land = w > h;
            sheet.inset = (int) dp(w > h ? 16 : 8) + Math.max(insL, insR);
            sheet.bottom = (int) (insB + dp(w > h ? (fs ? 12 : 22) : 12));
            RectF pr = restPic(w, h);
            measureExact(pic, (int) pr.width(), (int) pr.height());
            for (int i = 0; i < getChildCount(); i++) {
                View v = getChildAt(i);
                if (v == pic) continue;
                if (v == scrimT) measureExact(v, w, (int) dp(120));
                else if (v == scrimB) measureExact(v, w, (int) dp(160));
                else if (v == err || v == end || v == sheet) measureExact(v, w, h);
                else if (v == rail) measureExact(v, Math.max(0, w - sideL() - sideR()), (int) dp(32));
                else if (v == subs) v.measure(MeasureSpec.makeMeasureSpec((int) (w * 0.86f), MeasureSpec.AT_MOST), MeasureSpec.makeMeasureSpec(h, MeasureSpec.AT_MOST));
                else if (v == title) { title.setMaxW((int) (w - sideL() - sideR() - dp(56))); v.measure(MeasureSpec.UNSPECIFIED, MeasureSpec.UNSPECIFIED); }
                else if (v == bL || v == bR) measureExact(v, (int) dp(52), (int) dp(52));
                else if (v == bM) measureExact(v, (int) dp(68), (int) dp(68));
                else if (v == rider) measureExact(v, (int) dp(68), (int) dp(68));
                else if (v == more || v == bCC || v == bGear || v == bPip || v == bLock || v == bFs) measureExact(v, (int) dp(44), (int) dp(44));
                else v.measure(MeasureSpec.UNSPECIFIED, MeasureSpec.UNSPECIFIED);
            }
        }
        private void measureExact(View v, int w, int h) { v.measure(MeasureSpec.makeMeasureSpec(Math.max(0, w), MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(Math.max(0, h), MeasureSpec.EXACTLY)); }

        @Override protected void onLayout(boolean ch, int l, int t, int rr, int b) {
            int w = rr - l, h = b - t;
            RectF pr = restPic(w, h);
            pic.layout((int) pr.left, (int) pr.top, (int) pr.left + pic.getMeasuredWidth(), (int) pr.top + pic.getMeasuredHeight());
            scrimT.layout(0, 0, w, scrimT.getMeasuredHeight());
            scrimB.layout(0, h - scrimB.getMeasuredHeight(), w, h);
            int topY = topY(), sl = sideL(), sr = sideR();
            place(title, sl, topY);
            place(more, w - sr - more.getMeasuredWidth(), topY);
            float gap = clusterGap(w);
            int cx = w / 2, cy = h / 2;
            placeC(bM, cx, cy);
            placeC(bL, (int) (cx - dp(34) - gap - dp(26)), cy);
            placeC(bR, (int) (cx + dp(34) + gap + dp(26)), cy);
            place(chipR, (int) (cx + dp(34) + gap), cy - (int) dp(26));
            place(chipL, (int) (cx - dp(34) - gap) - chipL.getMeasuredWidth(), cy - (int) dp(26));
            int pillY = topY + (int) dp(54);
            place(top, (w - top.getMeasuredWidth()) / 2, pillY);
            place(hint, (w - hint.getMeasuredWidth()) / 2, pillY);
            int railBot = h - botPad(), railTop = railBot - rail.getMeasuredHeight();
            place(rail, sl, railTop);
            int rowTop = railTop - (int) dp(44);
            place(time, sl, rowTop);
            int x = w - sr;
            for (View v : new View[]{ bFs, bLock, bPip, bGear, bCC }) {
                if (!avail(v)) continue;
                x -= v.getMeasuredWidth();
                place(v, x, rowTop);
                x -= (int) dp(2);
            }
            place(resumeTag, sl, rowTop - (int) dp(8) - resumeTag.getMeasuredHeight());
            place(lockTag, (w - lockTag.getMeasuredWidth()) / 2, h - insB - (int) dp(24) - lockTag.getMeasuredHeight());
            int subBot = uiOn() ? rowTop - (int) dp(10) : h - botPad() - (int) dp(10);
            place(subs, (w - subs.getMeasuredWidth()) / 2, subBot - subs.getMeasuredHeight());
            err.layout(0, 0, w, h); end.layout(0, 0, w, h); sheet.layout(0, 0, w, h);
            rider.layout(0, 0, rider.getMeasuredWidth(), rider.getMeasuredHeight());
            if (!moOn && !dragging) applyRest(w, h);
            else placeRider();
        }
        private void place(View v, int x, int y) { v.layout(x, y, x + v.getMeasuredWidth(), y + v.getMeasuredHeight()); }
        private void placeC(View v, int cx, int cy) { int w = v.getMeasuredWidth(), h = v.getMeasuredHeight(); v.layout(cx - w / 2, cy - h / 2, cx - w / 2 + w, cy - h / 2 + h); }
    }

    private int sideL() { return (int) dp(land() ? 24 : 12) + insL; }
    private int sideR() { return (int) dp(land() ? 24 : 12) + insR; }
    private int topY() { return barsHidden ? (int) dp(land() ? 12 : 14) + cutT : insT + (int) dp(8); }
    private int botPad() { return insB + (int) dp(land() ? (fs ? 6 : 10) : 10); }
    private float clusterGap(int w) { return Math.max(dp(28), Math.min(dp(64), w * 0.12f)); }

    /** 停稳时画面的矩形：完整放进 */
    RectF restPic(int w, int h) { return fit(0, 0, w, h, aspect, true); }
    static RectF fit(float x, float y, float bw, float bh, float ar, boolean contain) {
        boolean wide = bw / bh > ar;
        float w, h;
        if (contain) { w = wide ? bh * ar : bw; h = wide ? bh : bw / ar; }
        else { w = wide ? bw : bh * ar; h = wide ? bw / ar : bh; }
        return new RectF(x + (bw - w) / 2, y + (bh - h) / 2, x + (bw - w) / 2 + w, y + (bh - h) / 2 + h);
    }

    void setAspect(float ar) {
        if (ar <= 0 || Math.abs(ar - aspect) < 1e-3) return;
        aspect = ar;
        box.requestLayout();
        // 画面层按新比例重新量过了，cur 里的画面矩形却还是旧比例：不跟着改，画面会被拉扁 / 压扁，直到下一次整体对齐
        int w = getWidth(), h = getHeight();
        if (w <= 0 || h <= 0) return;
        if (moOn && ("open".equals(mo) || "fade".equals(mo) || "back".equals(mo))) retargetPic(w, h);
        else if (rest && !moOn) applyRest(w, h);
    }
    /**
     * 正在长向全屏时比例变了（真实尺寸比网页给的 / 静帧的晚到）：从此刻的样子接着走，画面终点换成新比例。
     * 位置 / 尺寸四根弹簧从当前进度重起、按盒子保住速度；圆角 / 底色那根不动（交接途中那颗播放钮读它）。
     */
    private void retargetPic(int w, int h) {
        RectF p = restPic(w, h);
        double[] np = { p.left, p.top, p.width(), p.height() };
        for (int i = 0; i < 4; i++) {
            double vBox = (mB[i] - mA[i]) * sp[i].v;   // 盒子这一轴此刻的速度（像素每秒）
            double xi = sp[i].x;
            double boxNow = Spring.lerp(mA[i], mB[i], xi), picNow = Spring.lerp(mA[PX + i], mB[PX + i], xi);
            mA[i] = boxNow; mA[PX + i] = picNow; mB[PX + i] = np[i];
            double span = mB[i] - boxNow;
            double v = Math.abs(span) > 0.5 * d ? Spring.clamp(vBox / span, 0, 16) : 0;
            sp[i].set(sp[i].k, sp[i].z, 0, v, 0);
        }
    }

    // ———————————————— 形变（交接 / 收起 / 下滑跟手 / 弹回）————————————————
    static final int X = 0, Y = 1, WW = 2, HH = 3, R = 4, BG = 5, DIM = 6, PX = 7, PY = 8, PW = 9, PH = 10, OP = 11, RIDE = 12;
    private static final int[] AX = { 0, 1, 2, 3, 4, 4, 4, 0, 1, 2, 3, 4, 4 };
    final double[] cur = new double[13];
    private double[] mA, mB;
    private final Spring[] sp = { new Spring(), new Spring(), new Spring(), new Spring(), new Spring() };
    boolean moOn;
    String mo = "";
    private Runnable moDone, moNear;   // moNear：离终点只剩几像素时先跑（控件进场不等弹簧收完最后那点尾巴）
    private long lastNs = -1;

    double[] full() {
        int w = getWidth(), h = getHeight();
        RectF p = restPic(w, h);
        return new double[]{ 0, 0, w, h, 0, 1, 0.6, p.left, p.top, p.width(), p.height(), 1, 1 };
    }
    double[] card(RectF r, float radius, boolean cover) {
        RectF p = fit(r.left, r.top, r.width(), r.height(), aspect, !cover);
        return new double[]{ r.left, r.top, r.width(), r.height(), radius, 0, 0, p.left, p.top, p.width(), p.height(), 1, 0 };
    }

    void morphTo(String kind, double[] B, double k, double z, double[] vel, double ramp, Runnable done) { morphTo(kind, B, k, z, vel, ramp, done, null); }
    void morphTo(String kind, double[] B, double k, double z, double[] vel, double ramp, Runnable done, Runnable near) {
        double[] A = cur.clone();
        double[] v0 = vel;
        if (v0 == null && moOn && mA != null) {
            v0 = new double[4];
            for (int i = 0; i < 4; i++) v0[i] = (mB[i] - mA[i]) * sp[i].v;
        }
        for (int i = 0; i < 4; i++) {
            double span = B[i] - A[i];
            double v = v0 != null && Math.abs(span) > 0.5 * d ? Spring.clamp(v0[i] / span, 0, 16) : 0;
            sp[i].set(k, z, 0, v, ramp);
        }
        sp[4].set(k, z, 0, 0, ramp);
        mA = A; mB = B; moOn = true; mo = kind; moDone = done; moNear = near;
        wake();
    }
    void stopMorph() { moOn = false; mo = ""; }
    void setNow(double[] s) { System.arraycopy(s, 0, cur, 0, cur.length); applyCur(); }

    private boolean ticking;
    private void wake() { if (!ticking) { ticking = true; lastNs = -1; Choreographer.getInstance().postFrameCallback(frame); } }
    private final Choreographer.FrameCallback frame = new Choreographer.FrameCallback() {
        @Override public void doFrame(long ns) {
            if (!moOn) { ticking = false; return; }
            double dt = lastNs < 0 ? 1 / 60.0 : Math.min(0.1, (ns - lastNs) / 1e9);
            lastNs = ns;
            // 停稳按像素判：位置 / 尺寸四个量离终点不到 0.75 像素、速度不到 30 像素每秒；圆角 / 底色等共用那根离终点不到 0.4%。
            // 弹簧自己的判据（1e-4）对全屏这么大的跨度要多等三百来毫秒，那段时间画面已经不动了，控件却迟迟不出来
            boolean done = true;
            for (int i = 0; i < sp.length; i++) {
                Spring s = sp[i];
                s.step(dt);
                if (i < 4) {
                    double span = Math.abs(mB[i] - mA[i]);
                    if (Math.abs(s.x - 1) * span > 0.75 || Math.abs(s.v) * span > 30) done = false;
                } else if (Math.abs(s.x - 1) > 0.004 || Math.abs(s.v) > 0.05) done = false;
            }
            if (done) for (Spring s : sp) { s.x = 1; s.v = 0; }
            else if (moNear != null) {
                boolean near = sp[4].x > 0.97;
                for (int i = 0; i < 4 && near; i++) if (Math.abs(sp[i].x - 1) * Math.abs(mB[i] - mA[i]) > 3) near = false;
                if (near) { Runnable n = moNear; moNear = null; n.run(); }
            }
            for (int i = 0; i < cur.length; i++) cur[i] = Spring.lerp(mA[i], mB[i], sp[AX[i]].x);
            applyCur();
            if (done) {
                moOn = false; mo = ""; ticking = false;
                applyCur();   // 收掉交接途中那颗播放钮
                Runnable n = moNear; moNear = null;
                if (n != null) n.run();
                Runnable f = moDone; moDone = null;
                if (f != null) f.run();
                return;
            }
            Choreographer.getInstance().postFrameCallback(this);
        }
    };

    void applyCur() {
        box.set(cur[X], cur[Y], cur[WW], cur[HH], Math.max(0, cur[R]), Spring.clamp(cur[BG], 0, 1));
        dim.setAlpha((float) Spring.clamp(cur[DIM], 0, 1) * (float) Spring.clamp(cur[OP], 0, 1));
        box.setAlpha((float) Spring.clamp(cur[OP], 0, 1));
        RectF rp = restPic(getWidth(), getHeight());
        if (rp.width() > 0 && rp.height() > 0) {
            pic.setPivotX(0); pic.setPivotY(0);
            pic.setScaleX((float) (cur[PW] / rp.width()));
            pic.setScaleY((float) (cur[PH] / rp.height()));
            pic.setTranslationX((float) (cur[PX] - rp.left));
            pic.setTranslationY((float) (cur[PY] - rp.top));
        }
        // 交接途中那颗播放钮：从卡片上那颗（52）长成中央那颗（68），落地后由三钮接上
        if ("open".equals(mo) && riding) {
            if (rider.getVisibility() != VISIBLE) { rider.setVisibility(VISIBLE); rider.setAlpha(1); }
            placeRider();
        } else if (rider.getVisibility() == VISIBLE) rider.setVisibility(GONE);
    }
    boolean riding;   // 这次交接带不带那颗播放钮（落地后要接着播的才带）
    /** 播放钮摆在画面中心；尺寸 52 → 68 用缩放做（只量一次 68 的），图标 30 → 34 */
    private void placeRider() {
        if (rider.getVisibility() != VISIBLE) return;
        float m = (float) Spring.clamp(sp[4].x, 0, 1), s = (52 + 16 * m) / 68f;
        float half = dp(68) / 2f;
        float cx = (float) (cur[PX] + cur[PW] / 2), cy = (float) (cur[PY] + cur[PH] / 2);
        rider.setPivotX(half); rider.setPivotY(half);
        rider.setScaleX(s); rider.setScaleY(s);
        rider.setTranslationX(cx - half); rider.setTranslationY(cy - half);
        float icon = (30 + 4 * m) / s;
        if (Math.abs(icon - rider.iconDp) > 0.05f) { rider.iconDp = icon; rider.invalidate(); }
    }
    /** 停稳在全屏：所有量对齐到当前窗口（转屏 / 进出画中画后窗口变了也跟上） */
    void applyRest(int w, int h) {
        if (!rest) return;
        RectF p = restPic(w, h);
        double[] f = { 0, 0, w, h, 0, 1, cur[DIM], p.left, p.top, p.width(), p.height(), 1, 1 };
        setNow(f);
    }

    // ———————————————— 控件显隐 ————————————————
    boolean uiOn() { return rest && ctlOn && !locked && !pip && !errOn; }
    private boolean clusterOn() { return rest && ctlOn && !locked && !pip && !scrubbing && !endOn && !lp2x && !errOn && !sheet.isOpen() && !c.seekUi(); }

    /** 按当前状态把每样东西摆成该有的显隐（带过渡） */
    void sync() {
        boolean ui = uiOn(), cl = clusterOn(), tops = (ui || errOn) && (rest || errOn) && !pip;
        fade(scrimT, ui, 1, 280, 180, 0, 0);
        fade(scrimB, ui, 1, 280, 180, 0, 0);
        fade(title, tops, 1, 240, 160, -dp(6), 0);
        fade(more, tops, 1, 240, 160, -dp(6), 0);
        // 底栏：拖进度时那排按钮淡出、只留进度轨
        for (View v : new View[]{ time, rail, bCC, bGear, bPip, bLock, bFs }) {
            if (!avail(v)) { v.animate().cancel(); v.setTag(R_ON, false); v.setAlpha(0); v.setVisibility(GONE); continue; }
            fade(v, ui, v == rail || !scrubbing ? 1f : 0f, 240, 160, dp(8), 40);
        }
        boolean mute = chipL.getVisibility() == VISIBLE, muteR = chipR.getVisibility() == VISIBLE;
        fadeBtn(bL, cl, mute); fadeBtn(bM, cl, false); fadeBtn(bR, cl, muteR);
        backdrop.setActive(rest && !pip && firstFrame && (cl || tops || chipL.getVisibility() == VISIBLE || chipR.getVisibility() == VISIBLE || hint.getVisibility() == VISIBLE));
        box.requestLayout();
        if (ui) tickUi();
    }
    private static final int R_ON = 0x7f0f0002, R_A = 0x7f0f0003, R_AVAIL = 0x7f0f0004;

    /** 有没有这颗（字幕钮要有字幕、画中画钮要系统支持、锁定钮只在全屏）；和露不露分开记 */
    void setAvail(View v, boolean on) { v.setTag(R_AVAIL, on); }
    boolean avail(View v) { Object o = v.getTag(R_AVAIL); return o == null || (Boolean) o; }

    /** 显隐：进场 opacity 240 + 位移 340 减速、可延迟；退场 160 加速、不错开；收完 INVISIBLE（点不到）。a = 露着时的不透明度 */
    void fade(View v, boolean show, float a, int inMs, int outMs, float dy, int delay) {
        Object was = v.getTag(R_ON), wasA = v.getTag(R_A);
        if (was != null && (Boolean) was == show && (!show || (wasA != null && (Float) wasA == a))) return;
        boolean onlyAlpha = was != null && (Boolean) was && show;
        v.setTag(R_ON, show); v.setTag(R_A, a);
        v.animate().cancel();
        if (onlyAlpha) { v.animate().alpha(a).setStartDelay(0).setDuration(200).setInterpolator(W.FADE).withEndAction(null).start(); return; }
        if (show) {
            if (v.getVisibility() != VISIBLE) { v.setVisibility(VISIBLE); v.setAlpha(0); v.setTranslationY(dy); }
            v.animate().alpha(a).translationY(0).setStartDelay(delay).setDuration(dy != 0 ? 340 : inMs).setInterpolator(dy != 0 ? W.DECEL : W.FADE).withEndAction(null).start();
        } else {
            v.animate().alpha(0).translationY(dy).setStartDelay(0).setDuration(outMs).setInterpolator(dy != 0 ? W.ACCEL : W.FADE)
                .withEndAction(() -> { Object now = v.getTag(R_ON); if (now != null && !(Boolean) now) v.setVisibility(INVISIBLE); }).start();
        }
    }
    private void fadeBtn(W.Btn b, boolean show, boolean ghost) {
        if (b.ghost != ghost) { b.ghost = ghost; b.invalidate(); }
        fade(b, show, 1, 200, 200, 0, 0);
    }
    /** 交接落地那一下：中间那颗原样留下，±10 从它背后往两边滑出来（420 ms 减速，延迟 40 ms） */
    void handIn() {
        for (W.Btn b : new W.Btn[]{ bL, bR }) {
            float s = b == bL ? 1 : -1;
            b.setTag(R_ON, true); b.setTag(R_A, 1f);
            b.animate().cancel();
            b.setVisibility(VISIBLE);
            b.setAlpha(0); b.setTranslationX(s * dp(60)); b.setScaleX(0.6f); b.setScaleY(0.6f);
            b.animate().alpha(1).translationX(0).scaleX(1).scaleY(1).setStartDelay(40).setDuration(420).setInterpolator(W.DECEL).start();
        }
        bM.setTag(R_ON, true); bM.setTag(R_A, 1f); bM.animate().cancel(); bM.setVisibility(VISIBLE); bM.setAlpha(1);
    }

    /** 控件露着时每帧刷时间与进度（收着时不刷） */
    private boolean uiTicking;
    void tickUi() {
        if (uiTicking) return;
        uiTicking = true;
        postOnAnimation(uiTick);
    }
    private final Runnable uiTick = new Runnable() {
        @Override public void run() {
            uiTicking = false;
            if (getVisibility() != VISIBLE) return;
            refreshTime();
            if (uiOn() || c.seekUi()) { uiTicking = true; postOnAnimation(this); }
        }
    };
    void refreshTime() {
        double t = c.shownPos(), dur = c.dur();
        boolean known = dur > 0;
        time.set(t, dur, known);
        rail.set(t, dur, c.buffered(), known);
    }

    // ———————————————— 磨砂底更新 ————————————————
    @Override public void onBackdrop() {
        for (View v : new View[]{ title, more, bL, bM, bR, chipL, chipR, hint }) if (v.getVisibility() == VISIBLE) v.invalidate();
    }

    // ———————————————— 手势：轻点显隐、双击两侧 ±10、长按 2×、横滑拖进度、竖滑（下滑退出 / 上滑全屏 / 全屏里亮度音量）————————————————
    private static final class G {
        int mode;   // 0 待定 1 长按 2× 2 拖进度 3 下滑跟手 4 全屏下滑 5 上滑全屏 6 亮度 7 音量 9 放手
        float x0, y0, q0; double from; long t0;
    }
    static final int G_MAYBE = 0, G_LP = 1, G_SEEK = 2, G_DRAG = 3, G_FSDOWN = 4, G_FSUP = 5, G_BRIGHT = 6, G_VOL = 7, G_PASS = 9;
    private G g;
    private VelocityTracker vt;
    private final Runnable lpRun = () -> { if (g != null && g.mode == G_MAYBE) { g.mode = G_LP; VpView.this.c.longPress(true); } };
    boolean dragging;
    private double[] grab;
    private long lastTapT; private float lastTapX; private int lastTapSide; private boolean lastTapCtl;

    private int sideOf(float x) { float q = x / Math.max(1, getWidth()); return q < 1 / 3f ? -1 : q > 2 / 3f ? 1 : 0; }

    boolean stageTouch(MotionEvent e) {
        if (pip) return false;
        float x = e.getX(), y = e.getY();
        switch (e.getActionMasked()) {
            case MotionEvent.ACTION_DOWN: {
                if (vt != null) vt.recycle();
                vt = VelocityTracker.obtain(); vt.addMovement(e);
                // 交接途中按下：当场接住，停在手指下
                if (moOn && "open".equals(mo)) {
                    g = new G(); g.mode = G_DRAG; g.x0 = x; g.y0 = y;
                    dragStart();
                    return true;
                }
                if (!rest || c.closing()) return false;
                g = new G(); g.mode = G_MAYBE; g.x0 = x; g.y0 = y; g.q0 = x / Math.max(1, getWidth()); g.t0 = SystemClock.uptimeMillis();
                removeCallbacks(lpRun);
                if (!locked && c.isPlaying() && !errOn && !endOn) postDelayed(lpRun, 480);
                return true;
            }
            case MotionEvent.ACTION_MOVE: {
                if (g == null) return false;
                vt.addMovement(e);
                float dx = x - g.x0, dy = y - g.y0;
                if (g.mode == G_LP || g.mode == G_PASS) return true;
                if (g.mode == G_MAYBE) {
                    if (Math.abs(dx) < dp(10) && Math.abs(dy) < dp(10)) return true;
                    removeCallbacks(lpRun);
                    if (locked || errOn) { g.mode = G_PASS; return true; }
                    if (Math.abs(dx) > Math.abs(dy)) {
                        if (c.dur() > 0 && !endOn) { g.mode = G_SEEK; g.from = c.pos(); c.scrubBegin(); }
                        else { g.mode = G_PASS; return true; }
                    } else if (fs) {
                        if (g.q0 < 1 / 3f) { g.mode = G_BRIGHT; g.from = c.bright(); }
                        else if (g.q0 > 2 / 3f) { g.mode = G_VOL; g.from = c.volume(); }
                        else if (dy > 0) g.mode = G_FSDOWN;
                        else { g.mode = G_PASS; return true; }
                    } else if (dy > 0) { g.mode = G_DRAG; dragStart(); }
                    else g.mode = G_FSUP;
                    getParent().requestDisallowInterceptTouchEvent(true);
                }
                switch (g.mode) {
                    case G_SEEK: {
                        double span = Math.min(c.dur(), 90);
                        double tt = Math.max(0, Math.min(c.dur(), g.from + dx / Math.max(1, getWidth()) * span));
                        c.scrubTo(tt);
                        break;
                    }
                    case G_BRIGHT: c.setBright((float) (g.from - dy / (getHeight() * 0.7f))); break;
                    case G_VOL: c.setVolume((float) (g.from - dy / (getHeight() * 0.7f))); break;
                    case G_DRAG: dragMove(dx, dy); break;
                    default: break;
                }
                return true;
            }
            case MotionEvent.ACTION_UP: case MotionEvent.ACTION_CANCEL: {
                removeCallbacks(lpRun);
                if (g == null) return false;
                G s = g; g = null;
                boolean cancel = e.getActionMasked() == MotionEvent.ACTION_CANCEL;
                float dx = x - s.x0, dy = y - s.y0;
                vt.addMovement(e); vt.computeCurrentVelocity(1000);
                float vy = vt.getYVelocity();
                switch (s.mode) {
                    case G_MAYBE: if (!cancel) tap(x, y); break;
                    case G_LP: c.longPress(false); break;
                    case G_SEEK: c.scrubEnd(cancel ? s.from : c.scrubTarget()); break;
                    case G_BRIGHT: case G_VOL: c.levelDone(); break;
                    case G_FSDOWN: if (!cancel && dy > dp(80)) c.toggleFs(); break;
                    case G_FSUP: if (!cancel && dy < -dp(60)) c.toggleFs(); break;
                    case G_DRAG: dragEnd(cancel ? 0 : dy, cancel ? 0 : vy); break;
                    default: break;
                }
                return true;
            }
        }
        return true;
    }

    private void tap(float x, float y) {
        if (locked) { c.flashLock(); return; }
        if (errOn || endOn) { c.toggleCtl(); return; }
        long now = SystemClock.uptimeMillis();
        int side = sideOf(x);
        // 跳转胶囊还露着：同侧单击（或点在胶囊上）= 接着累计
        int chipSide = c.chipSide();
        if (chipSide != 0 && ((side != 0 && side == chipSide) || inChip(x, y, chipSide))) { c.skip(chipSide); lastTapT = 0; return; }
        if (now - lastTapT < 300 && side != 0 && side == lastTapSide && Math.abs(x - lastTapX) < dp(80)) {
            // 双击：撤掉第一下带出来的控件（定案：双击后控件不弹出来）
            if (!lastTapCtl) c.hideCtl();
            c.skip(side); lastTapT = 0;
            return;
        }
        lastTapT = now; lastTapX = x; lastTapSide = side; lastTapCtl = ctlOn;
        c.toggleCtl();
    }
    private boolean inChip(float x, float y, int side) {
        View v = side < 0 ? chipL : chipR;
        return v.getVisibility() == VISIBLE && x >= v.getLeft() && x <= v.getRight() && y >= v.getTop() && y <= v.getBottom();
    }
    /** 中央 ±10 钮被点：双击两侧时第二下可能落在刚露出来的钮上——那是双击，照双击办 */
    boolean clusterTapIsDouble(int side) {
        long now = SystemClock.uptimeMillis();
        boolean dbl = lastTapSide == side && now - lastTapT < 300;
        if (dbl) { lastTapT = 0; }
        return dbl;
    }

    // —— 下滑跟手（也是交接途中的「接住」）——
    /** 整层的播完 / 失败页只属于停稳的全屏：形变（下滑、收起）开始先淡出，停稳再回来 */
    void panes(boolean on) {
        for (View v : new View[]{ end, err }) {
            if (v.getVisibility() != VISIBLE) continue;
            v.animate().cancel();
            v.animate().alpha(on ? 1f : 0f).setDuration(on ? 200 : 140).setInterpolator(W.FADE).start();
        }
    }

    private void dragStart() {
        stopMorph();
        panes(false);
        dragging = true;
        grab = cur.clone();
        rest = false;
        c.onDragStart();
        sync();
    }
    private void dragMove(float dx, float dy) {
        if (grab == null) return;
        double[] g0 = grab;
        float H = getHeight();
        double dd = Math.max(0, dy);
        double k = 1 - Math.min(0.5, dd / (H * 1.15));
        double w = g0[WW] * k, h = g0[HH] * k;
        double f = Math.min(1, dd / dp(150));
        double bx = g0[X] + (g0[WW] - w) / 2 + dx * 0.6, by = g0[Y] + (g0[HH] - h) / 2 + dy * 0.82;
        cur[X] = bx; cur[Y] = by; cur[WW] = w; cur[HH] = h;
        cur[R] = g0[R] + (dp(22) - g0[R]) * f;
        cur[BG] = g0[BG] * (1 - f);
        // 画面跟着盒子一起缩放、平移（同一个变换），不重新按盒子铺
        cur[PX] = bx + (g0[PX] - g0[X]) * k; cur[PY] = by + (g0[PY] - g0[Y]) * k;
        cur[PW] = g0[PW] * k; cur[PH] = g0[PH] * k;
        cur[DIM] = g0[DIM] * (1 - Math.min(1, dd / (H * 0.7)) * 0.6);
        cur[OP] = 1; cur[RIDE] = 1;
        applyCur();
    }
    private void dragEnd(float dy, float vy) {
        dragging = false;
        double[] g0 = grab; grab = null;
        if (g0 == null) return;
        float H = getHeight();
        // 手指松开时的速度换算成盒子的速度，交给弹簧当起步速度（每个量各自接着走）
        double kd = -1 / (H * 1.15);
        double dh = g0[HH] * kd * vy, dw = g0[WW] * kd * vy;
        double[] vel = { -dw / 2, vy * 0.82 - dh / 2, dw, dh };
        if (dy > dp(90) || vy > dp(500)) { c.close(vel); return; }
        // 没拖够：从手指松开的地方弹回全屏
        double[] F = full();
        morphTo("back", F, 300, 0.9, vel, 0.12, null, () -> c.landed(false));
    }

    // ———————————————— 静帧 ————————————————
    void setStill(Bitmap b) {
        still.animate().cancel();
        still.setImageBitmap(b);
        still.setAlpha(1f);
        still.setVisibility(b != null ? VISIBLE : INVISIBLE);
        if (b != null) surface.setVisibility(VISIBLE);
    }
    /** 原生第一帧出来了：静帧淡掉（120 ms） */
    void dropStill() {
        if (still.getVisibility() != VISIBLE) return;
        still.animate().cancel();
        still.animate().alpha(0).setDuration(120).setInterpolator(W.FADE).withEndAction(() -> { still.setVisibility(INVISIBLE); still.setAlpha(1f); }).start();
    }

    // ———————————————— 画中画 ————————————————
    void setPip(boolean on) {
        pip = on;
        if (on) {
            sheet.close();
            for (View v : new View[]{ scrimT, scrimB, title, more, bL, bM, bR, chipL, chipR, top, hint, resumeTag, lockTag, time, rail, bCC, bGear, bPip, bLock, bFs })
                { v.animate().cancel(); v.setTag(R_ON, false); v.setAlpha(0); v.setVisibility(INVISIBLE); }
            subs.setVisibility(GONE);
        }
        backdrop.setActive(false);
        requestLayout();
        sync();
    }

    /** 画面在屏幕上的矩形（画中画的 sourceRectHint） */
    Rect picOnScreen() {
        int[] loc = new int[2];
        getLocationOnScreen(loc);
        RectF p = restPic(getWidth(), getHeight());
        return new Rect(loc[0] + Math.round(p.left), loc[1] + Math.round(p.top), loc[0] + Math.round(p.right), loc[1] + Math.round(p.bottom));
    }

    void setSubtitle(CharSequence s) {
        boolean on = !TextUtils.isEmpty(s) && !pip;
        subs.setText(on ? s : "");
        subs.setVisibility(on ? VISIBLE : GONE);
        if (on) box.requestLayout();
    }

    void release() {
        backdrop.release();
        removeCallbacks(lpRun);
        moOn = false;
    }

    @Override protected void onSizeChanged(int w, int h, int ow, int oh) {
        super.onSizeChanged(w, h, ow, oh);
        if (rest && !moOn && !dragging) post(() -> applyRest(getWidth(), getHeight()));
    }

    /** 盖层本身吃掉所有触摸（不漏给下面的 WebView）；交接到一半（停在卡片上那一下）也一样 */
    @Override public boolean onTouchEvent(MotionEvent e) { return getVisibility() == VISIBLE; }
}
