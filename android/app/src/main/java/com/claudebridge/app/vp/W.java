package com.claudebridge.app.vp;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.Typeface;
import android.os.Build;
import android.os.SystemClock;
import android.text.TextPaint;
import android.text.TextUtils;
import android.view.MotionEvent;
import android.view.View;
import android.view.animation.Interpolator;
import android.view.animation.LinearInterpolator;
import android.view.animation.PathInterpolator;

/**
 * 原生播放器的界面零件（全部自绘，尺寸单位 dp，照抄样稿 Player.svelte / 网页 VideoPlayer 的定案数值）。
 * 磨砂底经 Backdrop 取身后画面；图标经 Icon 画 viewerIcons 那套字形。
 */
final class W {
    private W() {}

    // —— 曲线（同 app.css 的 --ea-* 与样稿里的 cubic-bezier）——
    static final Interpolator FADE = new PathInterpolator(.4f, 0f, .6f, 1f);
    static final Interpolator DECEL = new PathInterpolator(.05f, .7f, .1f, 1f);
    static final Interpolator ACCEL = new PathInterpolator(.3f, 0f, .8f, .15f);
    static final Interpolator SPIN = new PathInterpolator(.2f, .7f, .2f, 1f);
    static final Interpolator BUMP = new PathInterpolator(.2f, .8f, .2f, 1f);
    static final Interpolator POP = new PathInterpolator(.34f, 1.26f, .5f, 1f);
    static final Interpolator STD = new PathInterpolator(.2f, 0f, 0f, 1f);
    static final Interpolator LINEAR = new LinearInterpolator();

    static Typeface face(int weight) {
        if (Build.VERSION.SDK_INT >= 28) return Typeface.create(Typeface.DEFAULT, weight, false);
        return weight >= 600 ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT;
    }
    static final Typeface MONO = Typeface.MONOSPACE;

    static TextPaint text(Context c, float sp, int weight, int color) {
        TextPaint p = new TextPaint(Paint.ANTI_ALIAS_FLAG);
        p.setTextSize(sp * c.getResources().getDisplayMetrics().scaledDensity);
        p.setTypeface(face(weight));
        p.setColor(color);
        p.setFontFeatureSettings("tnum");
        return p;
    }

    static String fmt(double t) {
        long s = Math.max(0, (long) Math.floor(t));
        long h = s / 3600, m = (s % 3600) / 60, ss = s % 60;
        return h > 0 ? h + ":" + (m < 10 ? "0" : "") + m + ":" + (ss < 10 ? "0" : "") + ss : m + ":" + (ss < 10 ? "0" : "") + ss;
    }

    /** 文字的阴影（网页 text-shadow: 0 1px 2px rgba(0,0,0,.35)）；画路径的阴影要 Android 9+ 硬件加速才支持，旧系统不加 */
    static void shadow(Paint p, float d, float a) { p.setShadowLayer(2 * d, 0, d, Backdrop.argb(a, 0, 0, 0)); }
    static void iconShadow(Paint p, float d, float a) { if (Build.VERSION.SDK_INT >= 28) p.setShadowLayer(1.5f * d, 0, d, Backdrop.argb(a, 0, 0, 0)); }

    /** 自绘零件的公共底子：dp 换算、按住反馈、可点区域 */
    abstract static class Base extends View {
        final float d;
        Backdrop bd;
        Runnable onClick;
        Base(Context c) { super(c); d = c.getResources().getDisplayMetrics().density; setLayerType(LAYER_TYPE_NONE, null); }
        float dp(float v) { return v * d; }
        boolean clickable = true;
        @Override public boolean onTouchEvent(MotionEvent e) {
            if (!clickable || onClick == null || getVisibility() != VISIBLE || getAlpha() < 0.05f) return false;
            switch (e.getActionMasked()) {
                case MotionEvent.ACTION_DOWN: setPressed(true); press(true); return true;
                case MotionEvent.ACTION_MOVE:
                    if (e.getX() < -dp(12) || e.getY() < -dp(12) || e.getX() > getWidth() + dp(12) || e.getY() > getHeight() + dp(12)) { if (isPressed()) { setPressed(false); press(false); } }
                    return true;
                case MotionEvent.ACTION_UP:
                    boolean was = isPressed();
                    setPressed(false); press(false);
                    if (was) { performClick(); onClick.run(); }
                    return true;
                case MotionEvent.ACTION_CANCEL: setPressed(false); press(false); return true;
            }
            return true;
        }
        @Override public boolean performClick() { super.performClick(); return true; }
        void press(boolean on) {}
    }

    // ———————————————— 圆钮：中央三钮（磨砂）、底栏的线稿钮（无底，按下出一圈浅底）、交接途中那颗 ————————————————
    static final class Btn extends Base {
        static final int FROST = 0, BAR = 1;
        final int style;
        String icon, icon2;     // icon2：播放 / 暂停交叉淡换时的另一枚
        float mix = 0;          // 0 = icon，1 = icon2
        float iconDp, stroke;
        float spin;             // vi-spin 那组的角度
        boolean ghost;          // 图标让给跳转胶囊（按钮本身照样能点）
        boolean busy;           // 中间那颗转圈
        private float busyA;    // 转圈的淡入
        private long busyT0;
        private final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint ip = new Paint(Paint.ANTI_ALIAS_FLAG);
        private Path[] sh;
        private int shW = -1;
        private float pressA = 0;

        Btn(Context c, int style, String icon, float iconDp, float stroke) {
            super(c); this.style = style; this.icon = icon; this.iconDp = iconDp; this.stroke = stroke;
            ip.setColor(0xffffffff);
            iconShadow(ip, d, style == FROST ? 0.28f : 0.35f);
        }
        void setIcon(String n) { if (!TextUtils.equals(n, icon)) { icon = n; invalidate(); } }

        /** 播放 ↔ 暂停：旧的淡出缩到 .6，新的回弹放大（样稿 .pp：140 ms 出、40 ms 后 320 ms 进） */
        private ValueAnimator mixAnim;
        void swap(String to) {
            if (TextUtils.equals(to, shown())) return;
            if (mixAnim != null) { mixAnim.removeAllUpdateListeners(); mixAnim.removeAllListeners(); mixAnim.cancel(); }
            if (icon2 != null && mix >= 0.5f) icon = icon2;
            icon2 = to; mix = 0;
            mixAnim = ValueAnimator.ofFloat(0f, 1f);
            mixAnim.setDuration(300);
            mixAnim.setInterpolator(LINEAR);
            mixAnim.addUpdateListener(a -> { mix = Math.min(1f, (float) a.getAnimatedFraction()); invalidate(); });
            mixAnim.addListener(new android.animation.AnimatorListenerAdapter() {
                @Override public void onAnimationEnd(android.animation.Animator a) { if (icon2 != null) icon = icon2; icon2 = null; mix = 0; invalidate(); }
            });
            mixAnim.start();
        }
        /** 不带动画直接换（落地、换项时） */
        void jump(String to) {
            if (mixAnim != null) { mixAnim.removeAllUpdateListeners(); mixAnim.removeAllListeners(); mixAnim.cancel(); mixAnim = null; }
            icon = to; icon2 = null; mix = 0; invalidate();
        }
        String shown() { return icon2 != null && mix >= 0.5f ? icon2 : icon; }

        void setBusy(boolean b) {
            if (b == busy) return;
            busy = b;
            if (b) { busyT0 = SystemClock.uptimeMillis(); }
            invalidate();
        }

        @Override void press(boolean on) {
            if (style == FROST) animate().scaleX(on ? 1.08f : 1f).scaleY(on ? 1.08f : 1f).setDuration(240).setInterpolator(BUMP).start();
            else {
                ValueAnimator a = ValueAnimator.ofFloat(pressA, on ? 1f : 0f);
                a.setDuration(90); a.setInterpolator(STD);
                a.addUpdateListener(v -> { pressA = (float) v.getAnimatedValue(); invalidate(); });
                a.start();
            }
        }

        @Override protected void onDraw(Canvas c) {
            int w = getWidth(), h = getHeight();
            float cx = w / 2f, cy = h / 2f, r = Math.min(w, h) / 2f;
            if (style == FROST && !ghost) {
                if (sh == null || shW != w) { sh = Backdrop.shapes(new RectF(cx - r, cy - r, cx + r, cy + r), r, d); shW = w; }
                Backdrop.frost(c, this, bd, sh[0], sh[1], sh[2], d, p, 1f);
            } else if (style == BAR && pressA > 0) {
                p.setColor(Backdrop.argb(0.14f * pressA, 255, 255, 255));
                c.drawCircle(cx, cy, r, p);
            }
            if (ghost) return;
            float sz = dp(iconDp);
            if (busy) {
                long el = SystemClock.uptimeMillis() - busyT0;
                busyA = Math.min(1f, el / 200f);
                float inset = dp(15), rr = r - inset - dp(1.5f);
                p.setStyle(Paint.Style.STROKE); p.setStrokeWidth(dp(3)); p.setStrokeCap(Paint.Cap.BUTT);
                p.setColor(Backdrop.argb(0.22f * busyA, 255, 255, 255));
                c.drawCircle(cx, cy, rr, p);
                p.setColor(Backdrop.argb(0.92f * busyA, 255, 255, 255));
                float rot = (el % 800) / 800f * 360f;
                c.drawArc(new RectF(cx - rr, cy - rr, cx + rr, cy + rr), rot - 90, 90, false, p);
                p.setStyle(Paint.Style.FILL);
                postInvalidateOnAnimation();
                return;
            }
            if (icon2 != null && mix > 0) {
                // 旧的 0–140 ms 淡出、缩到 .6；新的 40 ms 起 160 ms 淡入、320 ms 回弹放大（总长 300 ms，按比例折算）
                float ao = Math.max(0f, 1f - mix / 0.47f);
                drawIcon(c, icon, cx, cy, sz, ao, 0.6f + 0.4f * ao);
                float u = Math.max(0f, Math.min(1f, (mix - 0.13f) / 0.87f));
                drawIcon(c, icon2, cx, cy, sz, Math.min(1f, u / 0.55f), 0.6f + 0.4f * POP.getInterpolation(u));
            } else drawIcon(c, icon, cx, cy, sz, 1f, 1f);
        }
        private void drawIcon(Canvas c, String n, float cx, float cy, float sz, float a, float k) {
            Icon ic = n == null ? null : Icon.get(n);
            if (ic == null || a <= 0.01f) return;
            ip.setAlpha(Math.round(255 * a));
            ic.draw(c, cx, cy, sz * k, stroke, ip, spin);
        }
    }

    // ———————————————— 顶部左胶囊：返回 + 文件名 + 动态范围小标 ————————————————
    static final class TitlePill extends Base {
        String name = "", tag;
        Runnable onBack;
        private final TextPaint tp, tagP;
        private final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG), ip = new Paint(Paint.ANTI_ALIAS_FLAG);
        private Path[] sh; private int shW = -1, shH = -1;
        private float pressA;
        private int maxW = Integer.MAX_VALUE;

        TitlePill(Context c) {
            super(c);
            tp = text(c, 14.5f, 600, 0xffffffff); shadow(tp, d, 0.3f);
            tagP = text(c, 10f, 600, 0xebffffff); tagP.setTypeface(Typeface.create(MONO, Typeface.BOLD)); tagP.setLetterSpacing(0.04f);
            ip.setColor(0xffffffff); iconShadow(ip, d, 0.35f);
        }
        void setMaxW(int px) { maxW = px; }   // 只在父视图量它之前调（不再 requestLayout）
        void set(String name, String tag) { this.name = name == null ? "" : name; this.tag = tag; requestLayout(); invalidate(); }

        @Override protected void onMeasure(int ws, int hs) {
            float w = dp(44) + dp(2) + tp.measureText(name) + dp(14);
            if (tag != null) w += dp(8) + tagP.measureText(tag) + dp(10);
            setMeasuredDimension((int) Math.min(maxW, Math.ceil(w)), (int) dp(44));
        }
        @Override public boolean onTouchEvent(MotionEvent e) {
            if (getAlpha() < 0.05f || getVisibility() != VISIBLE) return false;
            boolean inBack = e.getX() < dp(46);
            switch (e.getActionMasked()) {
                case MotionEvent.ACTION_DOWN: if (!inBack) return true; setPressed(true); anim(1); return true;
                case MotionEvent.ACTION_UP: if (isPressed()) { setPressed(false); anim(0); if (onBack != null) onBack.run(); } return true;
                case MotionEvent.ACTION_CANCEL: setPressed(false); anim(0); return true;
                case MotionEvent.ACTION_MOVE: if (isPressed() && !inBack) { setPressed(false); anim(0); } return true;
            }
            return true;
        }
        private void anim(float to) {
            ValueAnimator a = ValueAnimator.ofFloat(pressA, to);
            a.setDuration(90); a.setInterpolator(STD);
            a.addUpdateListener(v -> { pressA = (float) v.getAnimatedValue(); invalidate(); });
            a.start();
        }
        @Override protected void onDraw(Canvas c) {
            int w = getWidth(), h = getHeight();
            if (sh == null || shW != w || shH != h) { sh = Backdrop.shapes(new RectF(0, 0, w, h), h / 2f, d); shW = w; shH = h; }
            Backdrop.frost(c, this, bd, sh[0], sh[1], sh[2], d, p, 1f);
            if (pressA > 0) { p.setColor(Backdrop.argb(0.14f * pressA, 255, 255, 255)); c.drawCircle(dp(2) + dp(22), h / 2f, dp(22), p); }
            Icon ic = Icon.get("back");
            if (ic != null) ic.draw(c, dp(2) + dp(22), h / 2f, dp(24), 2f, ip, 0);
            float x = dp(46);
            float tagW = tag != null ? dp(8) + tagP.measureText(tag) + dp(10) : 0;
            float room = w - x - dp(14) - tagW;
            String s = TextUtils.ellipsize(name, tp, Math.max(0, room), TextUtils.TruncateAt.END).toString();
            Paint.FontMetrics fm = tp.getFontMetrics();
            float by = h / 2f - (fm.ascent + fm.descent) / 2f;
            c.drawText(s, x, by, tp);
            if (tag != null) {
                float tx = x + tp.measureText(s) + dp(8), tw = tagP.measureText(tag) + dp(10), th = dp(15);
                RectF r = new RectF(tx, h / 2f - th / 2f, tx + tw, h / 2f + th / 2f);
                p.setStyle(Paint.Style.STROKE); p.setStrokeWidth(dp(1)); p.setColor(0x8cffffff);
                r.inset(dp(0.5f), dp(0.5f));
                c.drawRoundRect(r, dp(4), dp(4), p);
                p.setStyle(Paint.Style.FILL);
                Paint.FontMetrics tm = tagP.getFontMetrics();
                c.drawText(tag, tx + dp(5), h / 2f - (tm.ascent + tm.descent) / 2f + dp(0.5f), tagP);
            }
        }
    }

    // ———————————————— 跳转胶囊：那颗 ±10 钮原地长出一截，圆环转一圈、报累计秒数 ————————————————
    static final class Chip extends Base {
        final boolean left;
        int amt = 10;
        String unit = "秒";
        float spin, flip = 1;   // flip：数字从下面翻上来（0 → 1）
        private final TextPaint np, up;
        private final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG), ip = new Paint(Paint.ANTI_ALIAS_FLAG);
        private Path[] sh; private int shW = -1;
        private ValueAnimator spinA, flipA;

        Chip(Context c, boolean left) {
            super(c); this.left = left;
            np = text(c, 17, 600, 0xffffffff); shadow(np, d, 0.35f);
            up = text(c, 13, 500, 0xb8ffffff); shadow(up, d, 0.35f);
            ip.setColor(0xffffffff); iconShadow(ip, d, 0.28f);
            clickable = false;
        }
        @Override protected void onMeasure(int ws, int hs) {
            float tw = np.measureText(String.valueOf(amt)) + dp(3) + up.measureText(unit);
            setMeasuredDimension((int) Math.ceil(dp(52) - dp(5) + tw + dp(17)), (int) dp(52));
        }
        // 鼓一下绕圆环那头缩放（圆环和 ±10 钮重合，看起来是钮在长）
        @Override protected void onSizeChanged(int w, int h, int ow, int oh) { setPivotX(left ? w - dp(26) : dp(26)); setPivotY(h / 2f); }
        /** 又跳了一下：圆环转一圈（560 ms）、数字翻上来、胶囊鼓一下 */
        void beat(int amount) {
            boolean grow = String.valueOf(amount).length() != String.valueOf(amt).length();
            amt = amount;
            if (grow) requestLayout();
            if (spinA != null) spinA.cancel();
            spinA = ValueAnimator.ofFloat(0, left ? -360 : 360);
            spinA.setDuration(560); spinA.setInterpolator(SPIN);
            spinA.addUpdateListener(a -> { spin = (float) a.getAnimatedValue(); invalidate(); });
            spinA.start();
            if (flipA != null) flipA.cancel();
            flipA = ValueAnimator.ofFloat(0, 1);
            flipA.setDuration(200); flipA.setInterpolator(DECEL);
            flipA.addUpdateListener(a -> { flip = (float) a.getAnimatedValue(); invalidate(); });
            flipA.start();
            setScaleX(1f); setScaleY(1f);
            ValueAnimator b = ValueAnimator.ofFloat(0, 1);
            b.setDuration(340); b.setInterpolator(BUMP);
            b.addUpdateListener(a -> { float u = (float) a.getAnimatedValue(); float k = u < 0.3f ? 1 + 0.06f * (u / 0.3f) : 1 + 0.06f * (1 - (u - 0.3f) / 0.7f); setScaleX(k); setScaleY(k); });
            b.start();
        }
        @Override protected void onDraw(Canvas c) {
            int w = getWidth(), h = getHeight();
            if (sh == null || shW != w) { sh = Backdrop.shapes(new RectF(0, 0, w, h), h / 2f, d); shW = w; }
            Backdrop.frost(c, this, bd, sh[0], sh[1], sh[2], d, p, 1f);
            float ringCx = left ? w - dp(26) : dp(26);
            Icon ic = Icon.get(left ? "skipBack" : "skipFwd");
            if (ic != null) ic.draw(c, ringCx, h / 2f, dp(36), 1.5f, ip, spin);
            String n = String.valueOf(amt);
            float nw = np.measureText(n), uw = up.measureText(unit), tw = nw + dp(3) + uw;
            float tx = left ? dp(17) : dp(52) - dp(5);
            Paint.FontMetrics fm = np.getFontMetrics();
            float by = h / 2f - (fm.ascent + fm.descent) / 2f;
            int save = c.save();
            c.clipRect(tx - dp(2), 0, tx + nw + dp(2), h);
            np.setAlpha(Math.round(255 * flip));
            c.drawText(n, tx, by + (1 - flip) * dp(10), np);
            np.setAlpha(255);
            c.restoreToCount(save);
            c.drawText(unit, tx + nw + dp(3), by, up);
        }
    }

    // ———————————————— 顶部居中的深色胶囊：2× / 拖进度时间 / 亮度音量电平 ————————————————
    static final class Pill extends Base {
        static final int RATE = 0, SEEK = 1, LEVEL = 2, NOTE = 3;
        int kind = RATE;
        String a = "", b = "", e = "", icon;
        float level;
        private final TextPaint big, big16, sm, dim;
        private final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG), ip = new Paint(Paint.ANTI_ALIAS_FLAG);

        Pill(Context c) {
            super(c);
            big = text(c, 14, 600, 0xffffffff);
            big16 = text(c, 16, 600, 0xffffffff);
            sm = text(c, 13, 400, 0xffffffff);
            dim = text(c, 13, 400, 0x99ffffff);
            ip.setColor(0xffffffff);
            clickable = false;
        }
        void rate(String s) { kind = RATE; a = s; icon = "fastForward"; requestLayout(); invalidate(); }
        void seek(String t, String dur, String delta) { kind = SEEK; a = t; b = "/ " + dur; e = delta; requestLayout(); invalidate(); }
        void level(String ic, float v) { kind = LEVEL; icon = ic; level = v; requestLayout(); invalidate(); }
        void note(String ic, String s) { kind = NOTE; icon = ic; a = s; requestLayout(); invalidate(); }

        private float contentW() {
            switch (kind) {
                case RATE: return big.measureText(a) + dp(8) + dp(16);
                case SEEK: return big16.measureText(a) + dp(6) + dim.measureText(b) + dp(6) + dp(10) + sm.measureText(e);
                case LEVEL: return dp(18) + dp(8) + dp(120);
                default: return (icon != null ? dp(16) + dp(8) : 0) + sm.measureText(a);
            }
        }
        @Override protected void onMeasure(int ws, int hs) {
            setMeasuredDimension((int) Math.ceil(contentW() + dp(32)), (int) dp(kind == SEEK ? 40 : 36));
        }
        @Override protected void onDraw(Canvas c) {
            int w = getWidth(), h = getHeight();
            p.setColor(0x9e000000);
            c.drawRoundRect(new RectF(0, 0, w, h), h / 2f, h / 2f, p);
            float x = dp(16), cy = h / 2f;
            switch (kind) {
                case RATE: {
                    drawT(c, big, a, x, cy); x += big.measureText(a) + dp(8);
                    Icon ic = Icon.get("fastForward"); if (ic != null) ic.draw(c, x + dp(8), cy, dp(16), 1.6f, ip, 0);
                    break;
                }
                case SEEK: {
                    drawT(c, big16, a, x, cy); x += big16.measureText(a) + dp(6);
                    drawT(c, dim, b, x, cy); x += dim.measureText(b) + dp(6);
                    p.setColor(0x38ffffff); c.drawRect(x, cy - dp(8), x + dp(1), cy + dp(8), p); x += dp(10);
                    sm.setColor(0xdbffffff); drawT(c, sm, e, x, cy); sm.setColor(0xffffffff);
                    break;
                }
                case LEVEL: {
                    Icon ic = icon == null ? null : Icon.get(icon); if (ic != null) ic.draw(c, x + dp(9), cy, dp(18), 1.6f, ip, 0);
                    x += dp(18) + dp(8);
                    RectF tr = new RectF(x, cy - dp(1.5f), x + dp(120), cy + dp(1.5f));
                    p.setColor(0x3dffffff); c.drawRoundRect(tr, dp(1.5f), dp(1.5f), p);
                    tr.right = tr.left + dp(120) * Math.max(0, Math.min(1, level));
                    p.setColor(0xffffffff); c.drawRoundRect(tr, dp(1.5f), dp(1.5f), p);
                    break;
                }
                default: {
                    Icon ic = icon == null ? null : Icon.get(icon);
                    if (ic != null) { ic.draw(c, x + dp(8), cy, dp(16), 1.8f, ip, 0); x += dp(16) + dp(8); }
                    drawT(c, sm, a, x, cy);
                }
            }
        }
        static void drawT(Canvas c, Paint p, String s, float x, float cy) {
            Paint.FontMetrics fm = p.getFontMetrics();
            c.drawText(s, x, cy - (fm.ascent + fm.descent) / 2f, p);
        }
    }

    // ———————————————— 卡顿提示 / 「点按解锁」/「从 x:xx 继续」：可点的胶囊 ————————————————
    static final class Tag extends Base {
        String a = "", b, icon;
        boolean frost;
        private final TextPaint ap, bp;
        private final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG), ip = new Paint(Paint.ANTI_ALIAS_FLAG);
        private Path[] sh; private int shW = -1;

        Tag(Context c, boolean frost) {
            super(c); this.frost = frost;
            ap = text(c, frost ? 13 : 13.5f, 400, frost ? 0xccffffff : 0xffffffff); shadow(ap, d, 0.35f);
            bp = text(c, 13, 600, 0xffffffff); shadow(bp, d, 0.35f);
            ip.setColor(0xffffffff);
        }
        void set(String icon, String a, String b) { this.icon = icon; this.a = a; this.b = b; requestLayout(); invalidate(); }
        @Override protected void onMeasure(int ws, int hs) {
            float w = dp(18) + (icon != null ? dp(18) + dp(8) : 0) + ap.measureText(a) + (b != null ? dp(10) + dp(1) + dp(10) + bp.measureText(b) : 0) + dp(18);
            setMeasuredDimension((int) Math.ceil(w), (int) dp(44));
        }
        @Override void press(boolean on) { animate().alpha(on ? 0.8f : 1f).setDuration(90).start(); }
        @Override protected void onDraw(Canvas c) {
            int w = getWidth(), h = getHeight();
            if (frost) {
                if (sh == null || shW != w) { sh = Backdrop.shapes(new RectF(0, 0, w, h), h / 2f, d); shW = w; }
                Backdrop.frost(c, this, bd, sh[0], sh[1], sh[2], d, p, 1f);
            } else { p.setColor(0x9e000000); c.drawRoundRect(new RectF(0, 0, w, h), h / 2f, h / 2f, p); }
            float x = dp(18), cy = h / 2f;
            if (icon != null) { Icon ic = Icon.get(icon); if (ic != null) ic.draw(c, x + dp(9), cy, dp(18), 2f, ip, 0); x += dp(18) + dp(8); }
            Pill.drawT(c, ap, a, x, cy); x += ap.measureText(a);
            if (b != null) {
                x += dp(10); p.setColor(0x3dffffff); c.drawRect(x, cy - dp(9), x + dp(1), cy + dp(9), p); x += dp(1) + dp(10);
                Pill.drawT(c, bp, b, x, cy);
            }
        }
    }

    // ———————————————— 时间读数：已播 / 时长（点按切剩余）；时长未知时两截占位条 ————————————————
    static final class Time extends Base {
        double t, dur; boolean remain, known;
        private final TextPaint tp, dp2;
        private final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        Time(Context c) {
            super(c);
            tp = text(c, 14, 400, 0xffffffff); shadow(tp, d, 0.5f);
            dp2 = text(c, 14, 400, 0x99ffffff); shadow(dp2, d, 0.5f);
        }
        private int lastLen = -1;
        void set(double t, double dur, boolean known) {
            boolean ch = Math.floor(t) != Math.floor(this.t) || dur != this.dur || known != this.known;
            this.t = t; this.dur = dur; this.known = known;
            if (!ch) return;
            int len = known ? a().length() + fmt(dur).length() : -1;   // 位数变了才重排（每秒重排整个盒子太浪费）
            if (len != lastLen) { lastLen = len; requestLayout(); }
            invalidate();
        }
        private String a() { return remain ? "−" + fmt(Math.max(0, dur - t)) : fmt(t); }
        @Override protected void onMeasure(int ws, int hs) {
            float w = known ? dp(6) + tp.measureText(a()) + dp(3) + dp2.measureText(" / " + fmt(dur)) + dp(8) : dp(6) + dp(30) + dp(6) + dp(38) + dp(8);
            setMeasuredDimension((int) Math.ceil(w), (int) dp(44));
        }
        @Override protected void onDraw(Canvas c) {
            float cy = getHeight() / 2f, x = dp(6);
            if (!known) {
                long now = SystemClock.uptimeMillis();
                for (int i = 0; i < 2; i++) {
                    double ph = ((now - i * 200) % 1400) / 1400.0;
                    float a = (float) (0.22 * (1 - 0.55 * Math.sin(Math.PI * ph)));
                    p.setColor(Backdrop.argb(a, 255, 255, 255));
                    float bw = dp(i == 0 ? 30 : 38);
                    c.drawRoundRect(new RectF(x, cy - dp(3), x + bw, cy + dp(3)), dp(3), dp(3), p);
                    x += bw + dp(6);
                }
                postInvalidateOnAnimation();
                return;
            }
            String s = a();
            Pill.drawT(c, tp, s, x, cy); x += tp.measureText(s) + dp(3);
            Pill.drawT(c, dp2, " / " + fmt(dur), x, cy);
        }
    }

    // ———————————————— 进度轨：缓冲段 + 已播 + 滑块；拖动加粗、滑块放大；时长未知时一道扫光 ————————————————
    static final class Rail extends View {
        interface L { void begin(double t); void move(double t); void end(double t); }
        final float d;
        double t, dur, buf; boolean known;
        L listener;
        boolean drag;
        private float dragK;   // 0 → 1：轨道 3→5、滑块 1→1.34
        private ValueAnimator dragA;
        private final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint kp = new Paint(Paint.ANTI_ALIAS_FLAG);
        private double dragT;
        private long shimT0 = SystemClock.uptimeMillis();
        Rail(Context c) {
            super(c); d = c.getResources().getDisplayMetrics().density;
            kp.setColor(0xffffffff); kp.setShadowLayer(3 * d, 0, d, 0x59000000);
        }
        void set(double t, double dur, double buf, boolean known) {
            if (drag) { this.dur = dur; this.buf = buf; this.known = known; invalidate(); return; }
            this.t = t; this.dur = dur; this.buf = buf; this.known = known; invalidate();
        }
        private float left() { return 6 * d; }
        private float width() { return getWidth() - 12 * d; }
        private double at(float x) { return Math.max(0, Math.min(dur, (x - left()) / Math.max(1, width()) * dur)); }
        @Override public boolean onTouchEvent(MotionEvent e) {
            if (!known || dur <= 0 || listener == null || getAlpha() < 0.05f) return false;
            switch (e.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    getParent().requestDisallowInterceptTouchEvent(true);
                    drag = true; anim(1); dragT = at(e.getX()); t = dragT; listener.begin(dragT); invalidate(); return true;
                case MotionEvent.ACTION_MOVE:
                    dragT = at(e.getX()); t = dragT; listener.move(dragT); invalidate(); return true;
                case MotionEvent.ACTION_UP: case MotionEvent.ACTION_CANCEL:
                    drag = false; anim(0); listener.end(dragT); invalidate(); return true;
            }
            return true;
        }
        private void anim(float to) {
            if (dragA != null) dragA.cancel();
            dragA = ValueAnimator.ofFloat(dragK, to);
            dragA.setDuration(140); dragA.setInterpolator(STD);
            dragA.addUpdateListener(a -> { dragK = (float) a.getAnimatedValue(); invalidate(); });
            dragA.start();
        }
        @Override protected void onDraw(Canvas c) {
            float l = left(), w = width(), cy = getHeight() / 2f, th = 3 * d * (1 + 0.67f * dragK);
            RectF tr = new RectF(l, cy - th / 2, l + w, cy + th / 2);
            float rad = 2 * d;
            p.setShader(null);
            p.setColor(0x3dffffff);
            c.drawRoundRect(tr, rad, rad, p);
            if (!known || dur <= 0) {
                long el = (SystemClock.uptimeMillis() - shimT0) % 1300;
                float u = W.FADE.getInterpolation(el / 1300f);
                float sw = w * 0.3f, x0 = l + (-sw) + u * (w + sw * 1.4f) ;
                int save = c.save();
                c.clipRect(tr);
                p.setShader(new LinearGradient(x0, 0, x0 + sw, 0, new int[]{0x00ffffff, 0x8cffffff, 0x00ffffff}, null, Shader.TileMode.CLAMP));
                c.drawRect(x0, tr.top, x0 + sw, tr.bottom, p);
                p.setShader(null);
                c.restoreToCount(save);
                postInvalidateOnAnimation();
                return;
            }
            float pb = (float) Math.max(0, Math.min(1, buf / dur)), pp = (float) Math.max(0, Math.min(1, t / dur));
            int save = c.save();
            c.clipRect(tr);
            p.setColor(0x66ffffff);
            c.drawRoundRect(new RectF(l, tr.top, l + w * pb, tr.bottom), rad, rad, p);
            p.setColor(0xffffffff);
            c.drawRoundRect(new RectF(l, tr.top, l + w * pp, tr.bottom), rad, rad, p);
            c.restoreToCount(save);
            c.drawCircle(l + w * pp, cy, 6 * d * (1 + 0.34f * dragK), kp);
        }
    }

    /** 底部 / 顶部的渐变（内容铺到顶 / 底，控件底下化开；不是平切的通栏） */
    static final class Scrim extends View {
        final boolean top;
        private final Paint p = new Paint();
        Scrim(Context c, boolean top) { super(c); this.top = top; }
        @Override protected void onSizeChanged(int w, int h, int ow, int oh) {
            p.setShader(new LinearGradient(0, 0, 0, h, top ? 0x6b000000 : 0x00000000, top ? 0x00000000 : 0x8c000000, Shader.TileMode.CLAMP));
        }
        @Override protected void onDraw(Canvas c) { c.drawRect(0, 0, getWidth(), getHeight(), p); }
    }
}
