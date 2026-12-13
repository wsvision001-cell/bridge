package com.claudebridge.app.vp;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapShader;
import android.graphics.Canvas;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.Shader;
import android.os.SystemClock;
import android.text.TextPaint;
import android.text.TextUtils;
import android.view.MotionEvent;
import android.view.View;

/** 整层的状态：失败、播完（重播 / 下一个倒计时）。自绘，按钮按区域点。 */
final class Panes {
    private Panes() {}

    /** 两颗胶囊按钮（次要：浅底白字；主要：白底深字） */
    abstract static class Btns extends View {
        final float d;
        final RectF[] hit = { new RectF(), new RectF() };
        String[] labels = { null, null };
        int pressed = -1;
        final TextPaint bp;
        final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        Btns(Context c) { super(c); d = c.getResources().getDisplayMetrics().density; bp = W.text(c, 14, 600, 0xffffffff); }
        float dp(float v) { return v * d; }
        abstract void onBtn(int i);
        /** 在 (cx, y) 居中排两颗；只有一颗时就一颗 */
        void drawBtns(Canvas c, float cx, float y) {
            float gap = dp(10), h = dp(40);
            float w0 = labels[0] == null ? 0 : bp.measureText(labels[0]) + dp(40), w1 = labels[1] == null ? 0 : bp.measureText(labels[1]) + dp(40);
            float tot = w0 + w1 + (w0 > 0 && w1 > 0 ? gap : 0), x = cx - tot / 2f;
            for (int i = 0; i < 2; i++) {
                float w = i == 0 ? w0 : w1;
                if (w == 0) { hit[i].setEmpty(); continue; }
                hit[i].set(x, y, x + w, y + h);
                boolean pri = i == 1 || labels[0] == null;
                float k = pressed == i ? 0.97f : 1f;
                RectF r = new RectF(hit[i]);
                if (k != 1f) { float dx = r.width() * (1 - k) / 2, dy = r.height() * (1 - k) / 2; r.inset(dx, dy); }
                p.setColor(pri ? (pressed == i ? 0xccffffff : 0xffffffff) : (pressed == i ? 0x1fffffff : 0x24ffffff));
                c.drawRoundRect(r, h / 2, h / 2, p);
                bp.setColor(pri ? 0xff111113 : 0xffffffff);
                bp.setTextAlign(Paint.Align.CENTER);
                Paint.FontMetrics fm = bp.getFontMetrics();
                c.drawText(labels[i], r.centerX(), r.centerY() - (fm.ascent + fm.descent) / 2, bp);
                bp.setTextAlign(Paint.Align.LEFT);
                x += w + gap;
            }
        }
        int btnAt(float x, float y) { for (int i = 0; i < 2; i++) if (!hit[i].isEmpty() && hit[i].contains(x, y)) return i; return -1; }
        boolean onTouchBtns(MotionEvent e) {
            switch (e.getActionMasked()) {
                case MotionEvent.ACTION_DOWN: pressed = btnAt(e.getX(), e.getY()); invalidate(); return pressed >= 0;
                case MotionEvent.ACTION_MOVE: if (pressed >= 0 && btnAt(e.getX(), e.getY()) != pressed) { pressed = -1; invalidate(); } return true;
                case MotionEvent.ACTION_UP: { int pr = pressed; pressed = -1; invalidate(); if (pr >= 0) onBtn(pr); return true; }
                case MotionEvent.ACTION_CANCEL: pressed = -1; invalidate(); return true;
            }
            return true;
        }
    }

    /** 失败：图标、「视频加载失败」、哪一步失败、重试 / 切换到流畅画质 */
    static final class Error extends Btns {
        String title = "", detail = "";
        Runnable onRetry, onSmooth;
        private final TextPaint tp, dp2;
        private final Paint ip = new Paint(Paint.ANTI_ALIAS_FLAG);
        Error(Context c) {
            super(c);
            tp = W.text(c, 15, 600, 0xffffffff);
            dp2 = W.text(c, 12, 400, 0x99ffffff); dp2.setTypeface(W.MONO);
            ip.setColor(0x80ffffff);
            setBackgroundColor(0xff000000);
        }
        void set(String title, String detail, String retry, String smooth) {
            this.title = title; this.detail = detail == null ? "" : detail; labels[0] = retry; labels[1] = smooth; invalidate();
        }
        @Override void onBtn(int i) { Runnable r = i == 0 ? onRetry : onSmooth; if (labels[0] == null) r = onSmooth; if (r != null) r.run(); }
        @Override public boolean onTouchEvent(MotionEvent e) { return onTouchBtns(e); }
        @Override protected void onDraw(Canvas c) {
            float cx = getWidth() / 2f, cy = getHeight() / 2f;
            float top = cy - dp(70);
            Icon ic = Icon.get("error"); if (ic != null) ic.draw(c, cx, top + dp(15), dp(30), 1.6f, ip, 0);
            tp.setTextAlign(Paint.Align.CENTER); dp2.setTextAlign(Paint.Align.CENTER);
            float y = top + dp(30) + dp(8);
            Paint.FontMetrics fm = tp.getFontMetrics();
            c.drawText(title, cx, y - fm.ascent, tp); y += fm.descent - fm.ascent + dp(8);
            if (!detail.isEmpty()) {
                String s = TextUtils.ellipsize(detail, dp2, getWidth() - dp(48), TextUtils.TruncateAt.END).toString();
                Paint.FontMetrics f2 = dp2.getFontMetrics();
                c.drawText(s, cx, y - f2.ascent, dp2); y += f2.descent - f2.ascent;
            }
            drawBtns(c, cx, y + dp(18));
        }
    }

    /** 播完：没有下一个 = 中间一颗重播；有下一个 = 卡片（缩略图上一圈环随秒数收拢、名字、几秒后播放、取消 / 立即播放） */
    static final class End extends Btns {
        boolean cd;                 // 有倒计时卡片
        String kLabel = "", name = "", count = "";
        Bitmap thumb;
        long cdStart, cdMs = 5000;
        Runnable onReplay, onCancel, onNow;
        private final TextPaint kp, np, cp;
        private final Paint ip = new Paint(Paint.ANTI_ALIAS_FLAG), rp = new Paint(Paint.ANTI_ALIAS_FLAG), tpnt = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
        private final RectF thumbR = new RectF(), replayR = new RectF();
        private boolean thumbPressed, replayPressed;
        End(Context c) {
            super(c);
            kp = W.text(c, 12.5f, 400, 0x9effffff); kp.setLetterSpacing(0.04f);
            np = W.text(c, 16, 600, 0xffffffff);
            cp = W.text(c, 13, 400, 0xb8ffffff);
            ip.setColor(0xffffffff);
        }
        void replay() { cd = false; invalidate(); }
        void countdown(String k, String name, Bitmap thumb, String cancel, String now) {
            cd = true; kLabel = k; this.name = name; this.thumb = thumb; labels[0] = cancel; labels[1] = now; cdStart = SystemClock.uptimeMillis(); invalidate();
        }
        void setCount(String s) { count = s; invalidate(); }
        @Override void onBtn(int i) { Runnable r = i == 0 ? onCancel : onNow; if (r != null) r.run(); }
        @Override public boolean onTouchEvent(MotionEvent e) {
            if (!cd) {
                switch (e.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN: replayPressed = replayR.contains(e.getX(), e.getY()); invalidate(); return replayPressed;
                    case MotionEvent.ACTION_UP: if (replayPressed && onReplay != null) onReplay.run(); replayPressed = false; invalidate(); return true;
                    case MotionEvent.ACTION_CANCEL: replayPressed = false; invalidate(); return true;
                }
                return true;
            }
            int a = e.getActionMasked();
            if (a == MotionEvent.ACTION_DOWN) { thumbPressed = thumbR.contains(e.getX(), e.getY()); if (thumbPressed) { invalidate(); return true; } }
            if (thumbPressed) {
                if (a == MotionEvent.ACTION_UP) { thumbPressed = false; invalidate(); if (onNow != null) onNow.run(); }
                else if (a == MotionEvent.ACTION_CANCEL) { thumbPressed = false; invalidate(); }
                return true;
            }
            return onTouchBtns(e);
        }
        @Override protected void onDraw(Canvas c) {
            int w = getWidth(), h = getHeight();
            c.drawColor(cd ? 0x8c000000 : 0x59000000);
            float cx = w / 2f, cy = h / 2f;
            if (!cd) {
                float r = dp(36);
                replayR.set(cx - r, cy - r, cx + r, cy + r);
                rp.setColor(replayPressed ? 0x99000000 : 0x80000000);
                c.drawCircle(cx, cy, r, rp);
                Icon ic = Icon.get("replay"); if (ic != null) ic.draw(c, cx, cy, dp(34), 1.6f, ip, 0);
                return;
            }
            float cw = Math.min(dp(360), w * 0.86f), pad = dp(22);
            float thW = dp(168), thH = thW * 9 / 16f;
            Paint.FontMetrics fk = kp.getFontMetrics(), fn = np.getFontMetrics(), fc = cp.getFontMetrics();
            float ch = dp(20) + (fk.descent - fk.ascent) + dp(8) + thH + dp(8) + (fn.descent - fn.ascent) + dp(8) + (fc.descent - fc.ascent) + dp(8) + dp(10) + dp(40) + dp(18);
            RectF card = new RectF(cx - cw / 2, cy - ch / 2, cx + cw / 2, cy + ch / 2);
            rp.setColor(0xf0141416); c.drawRoundRect(card, dp(20), dp(20), rp);
            rp.setStyle(Paint.Style.STROKE); rp.setStrokeWidth(dp(1)); rp.setColor(0x14ffffff);
            c.drawRoundRect(card, dp(20), dp(20), rp); rp.setStyle(Paint.Style.FILL);
            float y = card.top + dp(20);
            kp.setTextAlign(Paint.Align.CENTER); np.setTextAlign(Paint.Align.CENTER); cp.setTextAlign(Paint.Align.CENTER);
            c.drawText(kLabel, cx, y - fk.ascent, kp); y += fk.descent - fk.ascent + dp(8);
            thumbR.set(cx - thW / 2, y, cx + thW / 2, y + thH);
            rp.setColor(0xff111111); c.drawRoundRect(thumbR, dp(12), dp(12), rp);
            if (thumb != null) {
                BitmapShader bs = new BitmapShader(thumb, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP);
                Matrix m = new Matrix();
                float s = Math.max(thW / thumb.getWidth(), thH / thumb.getHeight());
                m.setScale(s, s);
                m.postTranslate(thumbR.left + (thW - thumb.getWidth() * s) / 2, thumbR.top + (thH - thumb.getHeight() * s) / 2);
                bs.setLocalMatrix(m);
                tpnt.setShader(bs);
                tpnt.setColorFilter(new android.graphics.LightingColorFilter(0xffc7c7c7, 0));
                c.drawRoundRect(thumbR, dp(12), dp(12), tpnt);
                tpnt.setShader(null);
            }
            // 环 = 剩余秒数（图形化）
            float rr = dp(19), tcx = thumbR.centerX(), tcy = thumbR.centerY();
            rp.setColor(0x59000000); c.drawCircle(tcx, tcy, rr, rp);
            rp.setStyle(Paint.Style.STROKE); rp.setStrokeWidth(dp(2.5f)); rp.setColor(0x40ffffff); c.drawCircle(tcx, tcy, rr, rp);
            float frac = Math.min(1f, (SystemClock.uptimeMillis() - cdStart) / (float) cdMs);
            rp.setColor(0xffffffff); rp.setStrokeCap(Paint.Cap.ROUND);
            if (frac < 1f) c.drawArc(new RectF(tcx - rr, tcy - rr, tcx + rr, tcy + rr), -90 + 360 * frac, 360 * (1 - frac), false, rp);
            rp.setStyle(Paint.Style.FILL);
            Icon ic = Icon.get("play"); if (ic != null) ic.draw(c, tcx, tcy, dp(thumbPressed ? 18 : 20), 1.6f, ip, 0);
            y += thH + dp(8);
            c.drawText(TextUtils.ellipsize(name, np, cw - 2 * pad, TextUtils.TruncateAt.END).toString(), cx, y - fn.ascent, np); y += fn.descent - fn.ascent + dp(8);
            c.drawText(count, cx, y - fc.ascent, cp); y += fc.descent - fc.ascent + dp(8) + dp(10);
            drawBtns(c, cx, y);
            if (frac < 1f) postInvalidateOnAnimation();
        }
    }
}
