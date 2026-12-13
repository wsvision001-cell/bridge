package com.claudebridge.app.vp;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Outline;
import android.graphics.Paint;
import android.graphics.RectF;
import android.text.TextPaint;
import android.text.TextUtils;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewOutlineProvider;

import java.util.ArrayList;
import java.util.List;

/**
 * 播放器的底部弹层（样稿 Sheet.svelte）：齿轮 = 播放设置，⋮ = 这个文件。两级导航，子页从右边推进来。
 * 每个弹层一个固定高度（各级页面都排进这个高度）——切级时只有横推一个动画。横屏时贴右下角、宽 380，不盖住画面中间。
 * 进场从下面减速上来（340 ms），退场加速下去（200 ms）；后面一层 .32 的暗底，点暗底收起。
 */
final class Sheet extends ViewGroup {
    // —— 行 ——
    static final int HEAD = 0, ITEM = 1, TOGGLE = 2, OPT = 3, RATES = 4, KV = 5, BACK = 6, DL = 7;
    static final class Row {
        int kind; String id, icon, label, value, sub; boolean on, checked, chev; float prog = -1; int dl;   // dl: 0 无 / 1 下载中 / 2 已保存 / 3 失败；chev = 点了进子页
        float[] rates; float rate; String[][] kv;
        Row(int kind, String id) { this.kind = kind; this.id = id; }
    }
    interface Listener {
        void onRow(String menu, String page, Row row, int index);   // index：RATES 里点的第几格
        void onClosed();
    }

    final float d;
    Listener listener;
    String menu = "";             // 'gear' | 'more' | ''
    boolean land, open;
    int inset, bottom;            // dp → px 由调用方换好
    private final View scrim;
    private final Card card;
    private final Page[] pages = new Page[2];
    private String sub = "";
    private float push;           // 0 = 第一页，1 = 子页
    private ValueAnimator pushA, slideA, scrimA;
    private float slide = 1;      // 0 = 完全展开，1 = 收在下面
    private int cardH;

    Sheet(Context c) {
        super(c);
        d = c.getResources().getDisplayMetrics().density;
        scrim = new View(c);
        scrim.setBackgroundColor(0x52000000);
        scrim.setAlpha(0);
        scrim.setOnClickListener(v -> close());
        addView(scrim);
        card = new Card(c);
        addView(card);
        pages[0] = new Page(c, 0); pages[1] = new Page(c, 1);
        card.addView(pages[0]); card.addView(pages[1]);
        setVisibility(GONE);
    }

    private float dp(float v) { return v * d; }

    /** 打开某个弹层：先以收着的样子摆好，下一帧再滑上来 */
    void show(String menu, List<Row> root, int height) {
        this.menu = menu; this.sub = "";
        pages[0].set(root, null);
        pages[1].set(new ArrayList<>(), null);
        cardH = height;
        push = 0;
        open = true;
        setVisibility(VISIBLE);
        slide = 1;
        requestLayout();
        postOnAnimation(() -> { if (open) anim(true); });   // 先按收着的样子排好一帧，再滑上来
    }
    void close() {
        if (!open) return;
        open = false;
        anim(false);
    }
    boolean isOpen() { return open; }
    String page() { return sub; }

    /** 换内容不换页（开关、下载进度、勾选变了） */
    void refresh(List<Row> root, List<Row> subRows, String subTitle) {
        pages[0].set(root, null);
        if (!sub.isEmpty() && subRows != null) pages[1].set(subRows, subTitle);
        invalidateAll();
    }
    void invalidateAll() { pages[0].invalidate(); pages[1].invalidate(); }

    void goSub(String id, String title, List<Row> rows) {
        sub = id;
        pages[1].set(rows, title);
        animPush(1);
    }
    void goBack() { sub = ""; animPush(0); }

    private void animPush(float to) {
        if (pushA != null) pushA.cancel();
        pushA = ValueAnimator.ofFloat(push, to);
        pushA.setDuration(300); pushA.setInterpolator(W.STD);
        pushA.addUpdateListener(a -> { push = (float) a.getAnimatedValue(); card.requestLayout(); });
        pushA.start();
    }

    private void anim(boolean in) {
        if (slideA != null) slideA.cancel();
        slideA = ValueAnimator.ofFloat(slide, in ? 0f : 1f);
        slideA.setDuration(in ? 340 : 200);
        slideA.setInterpolator(in ? W.DECEL : W.ACCEL);
        slideA.addUpdateListener(a -> { slide = (float) a.getAnimatedValue(); place(); });
        slideA.addListener(new android.animation.AnimatorListenerAdapter() {
            @Override public void onAnimationEnd(android.animation.Animator a) {
                if (!open && slide >= 0.999f) { setVisibility(GONE); menu = ""; sub = ""; if (listener != null) listener.onClosed(); }
            }
        });
        slideA.start();
        scrim.animate().cancel();
        scrim.animate().alpha(in ? 1f : 0f).setDuration(in ? 280 : 200).setInterpolator(W.FADE).start();
    }

    private void place() {
        float travel = card.getHeight() + bottom + dp(8);
        card.setTranslationY(slide * travel);
    }

    @Override protected void onMeasure(int ws, int hs) {
        int w = MeasureSpec.getSize(ws), h = MeasureSpec.getSize(hs);
        setMeasuredDimension(w, h);
        scrim.measure(MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY));
        int cw = land ? (int) Math.min(dp(380), w - 2 * inset) : (int) Math.min(dp(440), w - 2 * inset);
        int ch = (int) Math.min(cardH, h - bottom - dp(12));
        card.measure(MeasureSpec.makeMeasureSpec(cw, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(ch, MeasureSpec.EXACTLY));
    }
    @Override protected void onLayout(boolean ch, int l, int t, int r, int b) {
        int w = r - l, h = b - t;
        scrim.layout(0, 0, w, h);
        int cw = card.getMeasuredWidth(), chh = card.getMeasuredHeight();
        int x = land ? w - inset - cw : (w - cw) / 2;
        card.layout(x, h - bottom - chh, x + cw, h - bottom);
        place();
    }

    @Override public boolean onInterceptTouchEvent(MotionEvent e) { return false; }

    /** 卡片：圆角 26、#1d1d1f、一圈 .5 的亮描边、投影；两页并排，横推切换 */
    private final class Card extends ViewGroup {
        private final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        Card(Context c) {
            super(c);
            setWillNotDraw(false);
            setClipToOutline(true);
            setOutlineProvider(new ViewOutlineProvider() {
                @Override public void getOutline(View v, Outline o) { o.setRoundRect(0, 0, v.getWidth(), v.getHeight(), dp(26)); }
            });
            setElevation(dp(18));
        }
        @Override protected void onMeasure(int ws, int hs) {
            int w = MeasureSpec.getSize(ws), h = MeasureSpec.getSize(hs);
            setMeasuredDimension(w, h);
            for (Page pg : pages) pg.measure(MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY));
        }
        @Override protected void onLayout(boolean ch, int l, int t, int r, int b) {
            int w = r - l, h = b - t, off = Math.round(-push * w);
            pages[0].layout(off, 0, off + w, h);
            pages[1].layout(off + w, 0, off + 2 * w, h);
        }
        @Override protected void onDraw(Canvas c) {
            c.drawColor(0xff1d1d1f);
        }
        @Override protected void dispatchDraw(Canvas c) {
            super.dispatchDraw(c);
            p.setStyle(Paint.Style.STROKE); p.setStrokeWidth(dp(0.5f)); p.setColor(0x1affffff);
            float in = dp(0.25f);
            c.drawRoundRect(new RectF(in, in, getWidth() - in, getHeight() - in), dp(26), dp(26), p);
            p.setStyle(Paint.Style.FILL);
        }
    }

    /** 一页：按行自绘，点哪行按 y 算 */
    private final class Page extends View {
        final int idx;
        List<Row> rows = new ArrayList<>();
        String title;
        private int pressed = -1, pressedCell = -1;
        private final TextPaint label, value, small, headName, headMeta, kvK, kvV, cell, cellSel;
        private final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG), ip = new Paint(Paint.ANTI_ALIAS_FLAG);
        private float scrollY, downY, downX;
        private boolean dragging;

        Page(Context c, int idx) {
            super(c); this.idx = idx;
            label = W.text(c, 15, 400, 0xfff2f2f2);
            value = W.text(c, 13.5f, 400, 0x8fffffff);
            small = W.text(c, 12.5f, 400, 0x8fffffff);
            headName = W.text(c, 14, 600, 0xfff2f2f2);
            headMeta = W.text(c, 12, 400, 0x8fffffff); headMeta.setTypeface(W.MONO);
            kvK = W.text(c, 12, 400, 0x80ffffff);
            kvV = W.text(c, 13.5f, 400, 0xfff2f2f2);
            cell = W.text(c, 15, 400, 0xfff2f2f2); cell.setTextAlign(Paint.Align.CENTER);
            cellSel = W.text(c, 15, 600, 0xff1d1d1f); cellSel.setTextAlign(Paint.Align.CENTER);
            ip.setColor(0xdbffffff);
        }
        void set(List<Row> r, String title) { rows = r; this.title = title; scrollY = 0; invalidate(); }

        private float hOf(Row r) {
            switch (r.kind) {
                case HEAD: return dp(56);
                case BACK: return dp(48);
                case OPT: return dp(64);
                case RATES: { int n = r.rates.length, rowsN = (n + 2) / 3; return dp(6) + rowsN * dp(48) + (rowsN - 1) * dp(8) + dp(4); }
                case KV: return ((r.kv.length + 1) / 2) * dp(60) + dp(4);
                default: return dp(56);
            }
        }
        private float contentH() { float h = dp(16); for (Row r : rows) h += hOf(r); return h; }

        @Override public boolean onTouchEvent(MotionEvent e) {
            switch (e.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    downY = e.getY(); downX = e.getX(); dragging = false;
                    hit(e.getX(), e.getY());
                    invalidate();
                    return true;
                case MotionEvent.ACTION_MOVE: {
                    float dy = e.getY() - downY;
                    float max = Math.max(0, contentH() - getHeight());
                    if (!dragging && Math.abs(dy) > dp(8) && max > 0) { dragging = true; pressed = -1; pressedCell = -1; }
                    if (dragging) { scrollY = Math.max(0, Math.min(max, scrollY - dy)); downY = e.getY(); invalidate(); }
                    else if (Math.abs(e.getX() - downX) > dp(10) || Math.abs(dy) > dp(10)) { pressed = -1; pressedCell = -1; invalidate(); }
                    return true;
                }
                case MotionEvent.ACTION_UP: {
                    int pr = pressed, pc = pressedCell;
                    pressed = -1; pressedCell = -1; invalidate();
                    if (pr >= 0 && pr < rows.size()) {
                        Row r = rows.get(pr);
                        if (r.kind == BACK) { goBack(); return true; }
                        if (listener != null) listener.onRow(menu, idx == 0 ? "" : sub, r, pc);
                    }
                    return true;
                }
                case MotionEvent.ACTION_CANCEL: pressed = -1; pressedCell = -1; invalidate(); return true;
            }
            return true;
        }
        private void hit(float x, float y) {
            pressed = -1; pressedCell = -1;
            float top = dp(8) - scrollY;
            for (int i = 0; i < rows.size(); i++) {
                Row r = rows.get(i);
                float h = hOf(r);
                if (y >= top && y < top + h) {
                    if (r.kind == HEAD || r.kind == KV) return;
                    pressed = i;
                    if (r.kind == RATES) {
                        float gx = dp(18), gw = getWidth() - dp(36), cw = (gw - 2 * dp(8)) / 3f;
                        int col = (int) Math.floor((x - gx) / (cw + dp(8))), row = (int) Math.floor((y - top - dp(6)) / (dp(48) + dp(8)));
                        int k = row * 3 + Math.max(0, Math.min(2, col));
                        if (col < 0 || col > 2 || k < 0 || k >= r.rates.length) { pressed = -1; return; }
                        pressedCell = k;
                    }
                    return;
                }
                top += h;
            }
        }

        @Override protected void onDraw(Canvas c) {
            float w = getWidth(), y = dp(8) - scrollY;
            for (int i = 0; i < rows.size(); i++) {
                Row r = rows.get(i);
                float h = hOf(r);
                if (y + h > 0 && y < getHeight()) drawRow(c, r, i, y, w, h);
                y += h;
            }
        }
        private void drawRow(Canvas c, Row r, int i, float y, float w, float h) {
            float cy = y + h / 2f;
            if (pressed == i && r.kind != RATES && r.kind != HEAD && r.kind != KV) { p.setColor(0x0fffffff); c.drawRect(0, y, w, y + h, p); }
            switch (r.kind) {
                case HEAD: {
                    Paint.FontMetrics a = headName.getFontMetrics(), b = headMeta.getFontMetrics();
                    float nameH = a.descent - a.ascent, metaH = b.descent - b.ascent, tot = nameH + dp(2) + metaH, top = cy - tot / 2f;
                    c.drawText(ell(r.label, headName, w - dp(40)), dp(20), top - a.ascent, headName);
                    c.drawText(ell(r.value == null ? "" : r.value, headMeta, w - dp(40)), dp(20), top + nameH + dp(2) - b.ascent, headMeta);
                    break;
                }
                case BACK: {
                    Icon ic = Icon.get("prev"); ip.setColor(0x66ffffff);
                    if (ic != null) ic.draw(c, dp(12) + dp(9), cy, dp(18), 1.6f, ip, 0);
                    ip.setColor(0xdbffffff);
                    TextPaint tp = headName; float old = tp.getTextSize();
                    tp.setTextSize(15 * getResources().getDisplayMetrics().scaledDensity);
                    W.Pill.drawT(c, tp, title == null ? "" : title, dp(12) + dp(18) + dp(6), cy);
                    tp.setTextSize(old);
                    break;
                }
                case ITEM: case TOGGLE: case DL: {
                    float x = dp(20);
                    if (r.icon != null) { Icon ic = Icon.get(r.icon); if (ic != null) ic.draw(c, x + dp(11), cy, dp(22), 1.6f, ip, 0); x += dp(22) + dp(14); }
                    float right = w - dp(18);
                    if (r.kind == TOGGLE) {
                        float sw = dp(38), sh = dp(22); RectF s = new RectF(right - sw, cy - sh / 2, right, cy + sh / 2);
                        p.setColor(r.on ? 0xfff2f2f2 : 0x2effffff); c.drawRoundRect(s, sh / 2, sh / 2, p);
                        p.setColor(r.on ? 0xff1d1d1f : 0xffffffff);
                        c.drawCircle(r.on ? s.right - dp(11) : s.left + dp(11), cy, dp(8), p);
                        right = s.left - dp(10);
                    } else if (r.kind == DL) {
                        if (r.dl == 1) {
                            float rr = dp(8); p.setStyle(Paint.Style.STROKE); p.setStrokeWidth(dp(2.2f)); p.setStrokeCap(Paint.Cap.ROUND);
                            p.setColor(0x33ffffff); c.drawCircle(right - dp(10), cy, rr, p);
                            p.setColor(0xffffffff);
                            RectF ar = new RectF(right - dp(10) - rr, cy - rr, right - dp(10) + rr, cy + rr);
                            if (r.prog >= 0) c.drawArc(ar, -90, 360 * r.prog, false, p);
                            else { float rot = (android.os.SystemClock.uptimeMillis() % 900) / 900f * 360f; c.drawArc(ar, rot - 90, 90, false, p); postInvalidateOnAnimation(); }
                            p.setStyle(Paint.Style.FILL);
                            right -= dp(30);
                        } else if (r.dl == 2) {
                            Icon ic = Icon.get("check"); ip.setColor(0xffffffff); if (ic != null) ic.draw(c, right - dp(9), cy, dp(18), 2f, ip, 0); ip.setColor(0xdbffffff);
                            right -= dp(18) + dp(8);
                            if (r.value != null) { float vw = value.measureText(r.value); c.drawText(r.value, right - vw, base(value, cy), value); right -= vw + dp(8); }
                        } else if (r.dl == 3 && r.value != null) {
                            float vw = value.measureText(r.value); c.drawText(r.value, right - vw, base(value, cy), value); right -= vw + dp(8);
                        }
                    } else {
                        Icon ch = Icon.get("chev");
                        if (r.chev && ch != null) { ip.setColor(0x66ffffff); ch.draw(c, right - dp(9), cy, dp(18), 1.6f, ip, 0); ip.setColor(0xdbffffff); right -= dp(18) + dp(8); }
                        if (r.value != null) { String v = ell(r.value, value, Math.max(dp(40), right - x - label.measureText(r.label) - dp(16))); float vw = value.measureText(v); c.drawText(v, right - vw, base(value, cy), value); right -= vw + dp(10); }
                    }
                    c.drawText(ell(r.label, label, right - x), x, base(label, cy), label);
                    break;
                }
                case OPT: {
                    float x = dp(24);
                    Paint.FontMetrics a = label.getFontMetrics(), b = small.getFontMetrics();
                    float lh = a.descent - a.ascent, sh = b.descent - b.ascent, tot = lh + dp(3) + (r.sub != null ? sh : 0), top = cy - tot / 2f;
                    float right = w - dp(18);
                    if (r.checked) { Icon ic = Icon.get("check"); ip.setColor(0xffffffff); if (ic != null) ic.draw(c, right - dp(10), cy, dp(20), 2f, ip, 0); ip.setColor(0xdbffffff); right -= dp(20) + dp(10); }
                    c.drawText(ell(r.label, label, right - x), x, (r.sub != null ? top - a.ascent : base(label, cy)), label);
                    if (r.sub != null) c.drawText(ell(r.sub, small, right - x), x, top + lh + dp(3) - b.ascent, small);
                    break;
                }
                case RATES: {
                    float gx = dp(18), gw = w - dp(36), cw = (gw - 2 * dp(8)) / 3f;
                    for (int k = 0; k < r.rates.length; k++) {
                        int col = k % 3, row = k / 3;
                        float cx0 = gx + col * (cw + dp(8)), cy0 = y + dp(6) + row * (dp(48) + dp(8));
                        RectF cr = new RectF(cx0, cy0, cx0 + cw, cy0 + dp(48));
                        boolean sel = Math.abs(r.rates[k] - r.rate) < 1e-3;
                        p.setColor(sel ? 0xfff2f2f2 : (pressed == i && pressedCell == k ? 0x1fffffff : 0x12ffffff));
                        c.drawRoundRect(cr, dp(14), dp(14), p);
                        String s = rateLabel(r.rates[k]);
                        TextPaint tp = sel ? cellSel : cell;
                        c.drawText(s, cr.centerX(), base(tp, cr.centerY()), tp);
                    }
                    break;
                }
                case KV: {
                    float colW = (w - dp(24) - dp(20) - dp(16)) / 2f;
                    for (int k = 0; k < r.kv.length; k++) {
                        int col = k % 2, row = k / 2;
                        float x = dp(24) + col * (colW + dp(16)), ry = y + dp(4) + row * dp(60);
                        Paint.FontMetrics a = kvK.getFontMetrics(), b = kvV.getFontMetrics();
                        float th = (a.descent - a.ascent) + dp(3) + (b.descent - b.ascent), top = ry + dp(30) - th / 2f;
                        c.drawText(r.kv[k][0], x, top - a.ascent, kvK);
                        TextPaint vp = kvV;
                        if (r.kv[k].length > 2 && "mono".equals(r.kv[k][2])) { vp = kvVMono(); }
                        c.drawText(ell(r.kv[k][1], vp, colW), x, top + (a.descent - a.ascent) + dp(3) - b.ascent, vp);
                    }
                    break;
                }
            }
        }
        private TextPaint mono;
        private TextPaint kvVMono() {
            if (mono == null) { mono = W.text(getContext(), 12.5f, 400, 0xfff2f2f2); mono.setTypeface(W.MONO); }
            return mono;
        }
        private float base(Paint p, float cy) { Paint.FontMetrics fm = p.getFontMetrics(); return cy - (fm.ascent + fm.descent) / 2f; }
        private String ell(String s, TextPaint p, float wmax) { return s == null ? "" : TextUtils.ellipsize(s, p, Math.max(0, wmax), TextUtils.TruncateAt.END).toString(); }
    }

    static String rateLabel(float r) {
        if (Math.abs(r - 1f) < 1e-3) return "1.0×";
        String s = String.valueOf(Math.round(r * 100) / 100.0);
        if (s.endsWith(".0")) s = s.substring(0, s.length() - 2);
        return s + "×";
    }

    // —— 行的高度（给调用方算弹层定高用）——
    static int heightOf(List<Row> rows, float d) {
        float h = 16 * d;
        for (Row r : rows) {
            switch (r.kind) {
                case HEAD: h += 56 * d; break;
                case BACK: h += 48 * d; break;
                case OPT: h += 64 * d; break;
                case RATES: { int n = r.rates.length, rowsN = (n + 2) / 3; h += 6 * d + rowsN * 48 * d + (rowsN - 1) * 8 * d + 4 * d; break; }
                case KV: h += ((r.kv.length + 1) / 2) * 60 * d + 4 * d; break;
                default: h += 56 * d;
            }
        }
        return Math.round(h);
    }
}
