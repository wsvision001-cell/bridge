package com.claudebridge.app.vp;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.SystemClock;
import android.view.Choreographer;
import android.view.PixelCopy;
import android.view.SurfaceView;
import android.view.View;

/**
 * 磨砂底的取样：画面在 SurfaceView 里（HDR 直通只能走它），它的像素不在视图树里，按钮读不到身后的画面。
 * 这里在按钮露着的时候，每 ~80 ms 用 PixelCopy 把画面缩到 1/12 拷一张，做饱和 1.5 + 三遍盒式模糊，
 * 按钮画自己时按它在屏幕上的位置取对应那一块垫底（等于 CSS 的 backdrop-filter: blur saturate）。
 * 只在有磨砂元素露着时取样（setActive），收起就停；PixelCopy 连着失败（受保护内容、个别机型）就退回不取样画面的深色底。
 */
final class Backdrop {
    interface Sink { void onBackdrop(); }

    private static final int DIV = 12;
    private static final long PERIOD_MS = 80;

    private final SurfaceView sv;
    private final Sink sink;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private HandlerThread th;
    private Handler bg;
    private Bitmap cap;
    private volatile Bitmap out;
    private volatile float sx = 1, sy = 1;   // out 像素 / SurfaceView 像素
    private boolean active, ticking;
    private volatile boolean busy;
    private long lastAt;
    private volatile int fails;
    private boolean dead;
    private final int[] svLoc = new int[2], vLoc = new int[2];

    Backdrop(SurfaceView sv, Sink sink) { this.sv = sv; this.sink = sink; }

    /** 有没有能用的底（取到过、且没被判失败） */
    boolean ready() { return out != null && fails < 3; }

    void setActive(boolean on) {
        if (dead || on == active) return;
        active = on;
        if (on) {
            if (th == null) { th = new HandlerThread("vp-backdrop"); th.start(); bg = new Handler(th.getLooper()); }
            if (!ticking) { ticking = true; Choreographer.getInstance().postFrameCallback(tick); }
        }
    }

    /** 画面换了（换片 / 换画质）：旧的底作废，等新帧 */
    void reset() { out = null; fails = 0; }

    void release() {
        dead = true; active = false;
        if (th != null) { th.quitSafely(); th = null; bg = null; }
    }

    private final Choreographer.FrameCallback tick = new Choreographer.FrameCallback() {
        @Override public void doFrame(long ns) {
            if (!active || dead) { ticking = false; return; }
            long now = SystemClock.uptimeMillis();
            if (!busy && now - lastAt >= PERIOD_MS && fails < 3) grab();
            Choreographer.getInstance().postFrameCallback(this);
        }
    };

    private void grab() {
        int w = sv.getWidth(), h = sv.getHeight();
        if (w <= 0 || h <= 0 || sv.getVisibility() != View.VISIBLE || !sv.getHolder().getSurface().isValid()) return;
        int bw = Math.max(8, w / DIV), bh = Math.max(8, h / DIV);
        if (cap == null || cap.getWidth() != bw || cap.getHeight() != bh) cap = Bitmap.createBitmap(bw, bh, Bitmap.Config.ARGB_8888);
        final Bitmap target = cap;
        final float fx = bw / (float) w, fy = bh / (float) h;
        busy = true; lastAt = SystemClock.uptimeMillis();
        try {
            PixelCopy.request(sv, target, (res) -> {
                if (res != PixelCopy.SUCCESS) { busy = false; fails++; return; }
                fails = 0;
                Bitmap blurred = blur(target);
                ui.post(() -> {
                    busy = false;
                    if (dead) return;
                    out = blurred; sx = fx; sy = fy;
                    sink.onBackdrop();
                });
            }, bg);
        } catch (Exception e) { busy = false; fails++; }
    }

    // ———————— 饱和 + 盒式模糊（在后台线程，图只有一百来像素宽） ————————
    private static Bitmap blur(Bitmap src) {
        int w = src.getWidth(), h = src.getHeight();
        int[] px = new int[w * h];
        src.getPixels(px, 0, w, 0, 0, w, h);
        for (int i = 0; i < px.length; i++) {
            int c = px[i];
            float r = (c >> 16) & 255, g = (c >> 8) & 255, b = c & 255;
            float l = 0.2126f * r + 0.7152f * g + 0.0722f * b;
            r = l + (r - l) * 1.5f; g = l + (g - l) * 1.5f; b = l + (b - l) * 1.5f;
            px[i] = 0xff000000 | (cl(r) << 16) | (cl(g) << 8) | cl(b);
        }
        int[] tmp = new int[w * h];
        for (int pass = 0; pass < 3; pass++) { box(px, tmp, w, h, 2, true); box(tmp, px, w, h, 2, false); }
        Bitmap o = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
        o.setPixels(px, 0, w, 0, 0, w, h);
        return o;
    }
    private static int cl(float v) { return v < 0 ? 0 : v > 255 ? 255 : (int) v; }
    private static void box(int[] in, int[] out, int w, int h, int r, boolean horiz) {
        int n = horiz ? w : h, lines = horiz ? h : w;
        for (int L = 0; L < lines; L++) {
            int sr = 0, sg = 0, sb = 0, cnt = 0;
            for (int k = -r; k <= r; k++) {
                int i = Math.max(0, Math.min(n - 1, k));
                int c = in[horiz ? L * w + i : i * w + L];
                sr += (c >> 16) & 255; sg += (c >> 8) & 255; sb += c & 255; cnt++;
            }
            for (int i = 0; i < n; i++) {
                out[horiz ? L * w + i : i * w + L] = 0xff000000 | ((sr / cnt) << 16) | ((sg / cnt) << 8) | (sb / cnt);
                int a = Math.max(0, i - r), b = Math.min(n - 1, i + r + 1);
                int ca = in[horiz ? L * w + a : a * w + L], cb = in[horiz ? L * w + b : b * w + L];
                sr += ((cb >> 16) & 255) - ((ca >> 16) & 255);
                sg += ((cb >> 8) & 255) - ((ca >> 8) & 255);
                sb += (cb & 255) - (ca & 255);
            }
        }
    }

    // ———————— 画：把身后那一块画面垫进 shape 里 ————————
    private final Paint bmpPaint = new Paint(Paint.FILTER_BITMAP_FLAG | Paint.ANTI_ALIAS_FLAG);

    /** 在 v 自己的坐标系里，把 shape 范围垫上身后画面的磨砂底（不含着色层）。没有底时什么也不画、返回 false。 */
    boolean paint(Canvas c, View v, Path shape) {
        Bitmap b = out;
        if (b == null || fails >= 3) return false;
        sv.getLocationInWindow(svLoc);
        v.getLocationInWindow(vLoc);
        int save = c.save();
        c.clipPath(shape);
        c.drawColor(0xff000000);   // 画面以外（上下黑边）是黑的
        c.translate(svLoc[0] - vLoc[0], svLoc[1] - vLoc[1]);
        c.scale(1f / sx, 1f / sy);
        c.drawBitmap(b, 0, 0, bmpPaint);
        c.restoreToCount(save);
        return true;
    }

    /** 磨砂材质：身后画面 + 深色着色 + 0.5 的亮描边 + 顶上一道 1 的高光（同样稿 .mat-frost 与网页 clusterGlass 的 CSS 退路）；
     *  取不到画面时退成不取样的深色半透明（样稿 .mat-solid）。alpha 乘到整体。 */
    static void frost(Canvas c, View v, Backdrop bd, Path shape, Path hairline, Path highlight, float density, Paint p, float alpha) {
        boolean got = bd != null && bd.paint(c, v, shape);
        p.setStyle(Paint.Style.FILL);
        p.setShader(null);
        p.setColor(got ? argb(0.38f * alpha, 22, 22, 24) : argb(0.56f * alpha, 18, 18, 20));
        c.drawPath(shape, p);
        p.setColor(argb((got ? 0.18f : 0.12f) * alpha, 255, 255, 255));
        if (highlight != null) c.drawPath(highlight, p);
        p.setStyle(Paint.Style.STROKE);
        p.setStrokeWidth(0.5f * density);
        p.setColor(argb((got ? 0.22f : 0.16f) * alpha, 255, 255, 255));
        if (hairline != null) c.drawPath(hairline, p);
        p.setStyle(Paint.Style.FILL);
    }

    /** 磨砂元素的三条路径：shape（圆 / 胶囊）、hairline（往里缩 0.25 的描边线）、highlight（贴着顶边那 1 的高光带） */
    static Path[] shapes(RectF r, float radius, float density) {
        Path shape = new Path();
        shape.addRoundRect(r, radius, radius, Path.Direction.CW);
        float in = 0.25f * density;
        Path hair = new Path();
        RectF ri = new RectF(r.left + in, r.top + in, r.right - in, r.bottom - in);
        hair.addRoundRect(ri, Math.max(0, radius - in), Math.max(0, radius - in), Path.Direction.CW);
        Path down = new Path();
        down.addRoundRect(new RectF(r.left, r.top + density, r.right, r.bottom + density), radius, radius, Path.Direction.CW);
        Path hl = new Path();
        hl.op(shape, down, Path.Op.DIFFERENCE);
        return new Path[]{ shape, hair, hl };
    }

    static int argb(float a, int r, int g, int b) {
        int ai = Math.max(0, Math.min(255, Math.round(a * 255)));
        return (ai << 24) | (r << 16) | (g << 8) | b;
    }
}
