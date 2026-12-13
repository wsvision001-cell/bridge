package com.claudebridge.app.vp;

import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 网页查看器那套线稿图标（web/src/lib/viewerIcons.js，经 VpIcons 抄过来）的原生画法。
 * 只认 viewerIcons 用到的 SVG 子集：path / circle / rect（rx、ry）、g.vi-spin；属性 fill、stroke、stroke-width、fill-rule。
 * 语义同网页的 viewerSvg()：外层 fill=none + stroke=currentColor + 给定描边粗细；实心的那几枚外层 fill=currentColor、不描边。
 * 描边粗细是 24 网格里的单位（随尺寸一起缩放），和网页一致。
 */
final class Icon {
    private static final class El {
        final Path path;
        final boolean fill, stroke, spin, evenOdd;
        final float sw;   // 元素自带的 stroke-width；<0 = 跟外层
        El(Path p, boolean fill, boolean stroke, boolean spin, boolean evenOdd, float sw) {
            this.path = p; this.fill = fill; this.stroke = stroke; this.spin = spin; this.evenOdd = evenOdd; this.sw = sw;
        }
    }

    private final List<El> els = new ArrayList<>();
    private static final HashMap<String, Icon> CACHE = new HashMap<>();

    /** 取图标（解析一次后缓存）；没有这枚返回 null。只在 UI 线程用。 */
    static Icon get(String name) {
        Icon ic = CACHE.get(name);
        if (ic != null) return ic;
        String svg = VpIcons.svg(name);
        if (svg == null) return null;
        ic = new Icon(svg, VpIcons.solid(name));
        CACHE.put(name, ic);
        return ic;
    }

    private static final Pattern TAG = Pattern.compile("<(path|circle|rect|g)\\b([^>]*?)/?>|</g>");
    private static final Pattern ATTR = Pattern.compile("([a-zA-Z-]+)=\"([^\"]*)\"");

    private Icon(String svg, boolean solid) {
        Matcher m = TAG.matcher(svg);
        boolean spin = false;
        while (m.find()) {
            if (m.group(1) == null) { spin = false; continue; }   // </g>
            String tag = m.group(1);
            HashMap<String, String> a = new HashMap<>();
            Matcher am = ATTR.matcher(m.group(2));
            while (am.find()) a.put(am.group(1), am.group(2));
            if ("g".equals(tag)) { spin = String.valueOf(a.get("class")).contains("vi-spin"); continue; }
            Path p = new Path();
            if ("path".equals(tag)) { try { parsePath(a.get("d"), p); } catch (Exception ignored) { /* 坏数据：画到哪算哪 */ } }
            else if ("circle".equals(tag)) p.addCircle(f(a, "cx"), f(a, "cy"), f(a, "r"), Path.Direction.CW);
            else {
                float x = f(a, "x"), y = f(a, "y"), w = f(a, "width"), h = f(a, "height");
                float rx = a.containsKey("rx") ? f(a, "rx") : (a.containsKey("ry") ? f(a, "ry") : 0);
                float ry = a.containsKey("ry") ? f(a, "ry") : rx;
                rx = Math.min(rx, w / 2); ry = Math.min(ry, h / 2);
                p.addRoundRect(new RectF(x, y, x + w, y + h), rx, ry, Path.Direction.CW);
            }
            String fa = a.get("fill"), sa = a.get("stroke");
            boolean fill = solid ? !"none".equals(fa) : (fa != null && !"none".equals(fa));
            boolean stroke = solid ? (sa != null && !"none".equals(sa)) : !"none".equals(sa);
            float sw = a.containsKey("stroke-width") ? f(a, "stroke-width") : -1;
            boolean eo = "evenodd".equals(a.get("fill-rule"));
            if (eo) p.setFillType(Path.FillType.EVEN_ODD);
            els.add(new El(p, fill, stroke, spin, eo, sw));
        }
    }

    private static float f(HashMap<String, String> a, String k) {
        try { return Float.parseFloat(a.get(k)); } catch (Exception e) { return 0; }
    }

    /**
     * 以 (cx, cy) 为中心画成 size × size。stroke = 外层描边粗细（24 网格单位）；spinDeg = vi-spin 那一组绕 (12, 12.9) 转的角度。
     * paint 由调用方给（颜色、阴影在外面设好），这里只改 style / strokeWidth。
     */
    void draw(Canvas c, float cx, float cy, float size, float stroke, Paint p, float spinDeg) {
        float s = size / 24f;
        int save = c.save();
        c.translate(cx - size / 2f, cy - size / 2f);
        c.scale(s, s);
        p.setStrokeCap(Paint.Cap.ROUND);
        p.setStrokeJoin(Paint.Join.ROUND);
        for (El e : els) {
            int sv = -1;
            if (e.spin && spinDeg != 0) { sv = c.save(); c.rotate(spinDeg, 12f, 12.9f); }
            if (e.fill) { p.setStyle(Paint.Style.FILL); c.drawPath(e.path, p); }
            if (e.stroke) {
                p.setStyle(Paint.Style.STROKE);
                p.setStrokeWidth(e.sw >= 0 ? e.sw : stroke);
                c.drawPath(e.path, p);
            }
            if (sv >= 0) c.restoreToCount(sv);
        }
        p.setStyle(Paint.Style.FILL);
        c.restoreToCount(save);
    }

    // ———————————————— SVG path data ————————————————

    private static final class Scan {
        final String s; int i;
        Scan(String s) { this.s = s; }
        void skip() { while (i < s.length()) { char ch = s.charAt(i); if (ch == ' ' || ch == ',' || ch == '\n' || ch == '\t' || ch == '\r') i++; else break; } }
        boolean num() { skip(); if (i >= s.length()) return false; char ch = s.charAt(i); return ch == '-' || ch == '+' || ch == '.' || (ch >= '0' && ch <= '9'); }
        float n() {
            skip();
            int st = i;
            if (i < s.length() && (s.charAt(i) == '-' || s.charAt(i) == '+')) i++;
            boolean dot = false, exp = false;
            while (i < s.length()) {
                char ch = s.charAt(i);
                if (ch >= '0' && ch <= '9') { i++; }
                else if (ch == '.' && !dot && !exp) { dot = true; i++; }
                else if ((ch == 'e' || ch == 'E') && !exp) { exp = true; i++; if (i < s.length() && (s.charAt(i) == '-' || s.charAt(i) == '+')) i++; }
                else break;
            }
            return Float.parseFloat(s.substring(st, i));
        }
        /** 弧线的两个标志位可以挤在一起写（"011"），单独按一个字符读 */
        boolean flag() { skip(); char ch = s.charAt(i++); return ch == '1'; }
    }

    static void parsePath(String d, Path p) {
        if (d == null) return;
        Scan sc = new Scan(d);
        float x = 0, y = 0, sx = 0, sy = 0, cx = 0, cy = 0;   // 当前点、子路径起点、上一个控制点
        char cmd = 0, prev = 0;
        while (true) {
            sc.skip();
            if (sc.i >= d.length()) break;
            char ch = d.charAt(sc.i);
            if (Character.isLetter(ch)) { cmd = ch; sc.i++; }
            else if (cmd == 0) break;
            boolean rel = Character.isLowerCase(cmd);
            switch (Character.toUpperCase(cmd)) {
                case 'M': {
                    float nx = sc.n(), ny = sc.n();
                    if (rel) { nx += x; ny += y; }
                    p.moveTo(nx, ny); x = sx = nx; y = sy = ny;
                    cmd = rel ? 'l' : 'L';   // M 后面跟着的数对当 L
                    cx = x; cy = y;
                    break;
                }
                case 'L': { float nx = sc.n(), ny = sc.n(); if (rel) { nx += x; ny += y; } p.lineTo(nx, ny); x = nx; y = ny; cx = x; cy = y; break; }
                case 'H': { float nx = sc.n(); if (rel) nx += x; p.lineTo(nx, y); x = nx; cx = x; cy = y; break; }
                case 'V': { float ny = sc.n(); if (rel) ny += y; p.lineTo(x, ny); y = ny; cx = x; cy = y; break; }
                case 'C': {
                    float x1 = sc.n(), y1 = sc.n(), x2 = sc.n(), y2 = sc.n(), nx = sc.n(), ny = sc.n();
                    if (rel) { x1 += x; y1 += y; x2 += x; y2 += y; nx += x; ny += y; }
                    p.cubicTo(x1, y1, x2, y2, nx, ny); cx = x2; cy = y2; x = nx; y = ny;
                    break;
                }
                case 'S': {
                    float x2 = sc.n(), y2 = sc.n(), nx = sc.n(), ny = sc.n();
                    if (rel) { x2 += x; y2 += y; nx += x; ny += y; }
                    char pu = Character.toUpperCase(prev);
                    float x1 = (pu == 'C' || pu == 'S') ? 2 * x - cx : x, y1 = (pu == 'C' || pu == 'S') ? 2 * y - cy : y;
                    p.cubicTo(x1, y1, x2, y2, nx, ny); cx = x2; cy = y2; x = nx; y = ny;
                    break;
                }
                case 'Q': {
                    float x1 = sc.n(), y1 = sc.n(), nx = sc.n(), ny = sc.n();
                    if (rel) { x1 += x; y1 += y; nx += x; ny += y; }
                    p.quadTo(x1, y1, nx, ny); cx = x1; cy = y1; x = nx; y = ny;
                    break;
                }
                case 'T': {
                    float nx = sc.n(), ny = sc.n();
                    if (rel) { nx += x; ny += y; }
                    char pu = Character.toUpperCase(prev);
                    float x1 = (pu == 'Q' || pu == 'T') ? 2 * x - cx : x, y1 = (pu == 'Q' || pu == 'T') ? 2 * y - cy : y;
                    p.quadTo(x1, y1, nx, ny); cx = x1; cy = y1; x = nx; y = ny;
                    break;
                }
                case 'A': {
                    float rx = sc.n(), ry = sc.n(), rot = sc.n();
                    boolean large = sc.flag(), sweep = sc.flag();
                    float nx = sc.n(), ny = sc.n();
                    if (rel) { nx += x; ny += y; }
                    arc(p, x, y, nx, ny, rx, ry, rot, large, sweep);
                    x = nx; y = ny; cx = x; cy = y;
                    break;
                }
                case 'Z': { p.close(); x = sx; y = sy; cx = x; cy = y; break; }
                default: return;
            }
            prev = cmd;
            // 同一命令后面还跟着数字：隐式重复（Z 没有参数，不重复）
            if (Character.toUpperCase(cmd) == 'Z') cmd = 0;
            else if (!sc.num()) { /* 下一个是字母或到头 */ }
        }
    }

    /** SVG 端点式弧线 → 若干段三次贝塞尔（规范 F.6.5 换成圆心式，再按 ≤90° 分段）。 */
    private static void arc(Path p, float x0, float y0, float x1, float y1, float rx, float ry, float rotDeg, boolean large, boolean sweep) {
        if (rx == 0 || ry == 0) { p.lineTo(x1, y1); return; }
        rx = Math.abs(rx); ry = Math.abs(ry);
        double phi = Math.toRadians(rotDeg), cos = Math.cos(phi), sin = Math.sin(phi);
        double dx = (x0 - x1) / 2.0, dy = (y0 - y1) / 2.0;
        double x1p = cos * dx + sin * dy, y1p = -sin * dx + cos * dy;
        double lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
        if (lam > 1) { double s = Math.sqrt(lam); rx *= s; ry *= s; }
        double num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
        double den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
        double co = den == 0 ? 0 : Math.sqrt(Math.max(0, num / den));
        if (large == sweep) co = -co;
        double cxp = co * rx * y1p / ry, cyp = -co * ry * x1p / rx;
        double cxx = cos * cxp - sin * cyp + (x0 + x1) / 2.0, cyy = sin * cxp + cos * cyp + (y0 + y1) / 2.0;
        double t1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
        double dt = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
        if (!sweep && dt > 0) dt -= 2 * Math.PI;
        else if (sweep && dt < 0) dt += 2 * Math.PI;
        int segs = (int) Math.ceil(Math.abs(dt) / (Math.PI / 2) - 1e-7);
        if (segs < 1) segs = 1;
        double d = dt / segs, k = 4.0 / 3.0 * Math.tan(d / 4);
        double a = t1;
        for (int i = 0; i < segs; i++) {
            double c1 = Math.cos(a), s1 = Math.sin(a), c2 = Math.cos(a + d), s2 = Math.sin(a + d);
            double ex1 = c1 - k * s1, ey1 = s1 + k * c1, ex2 = c2 + k * s2, ey2 = s2 - k * c2;
            float[] q1 = pt(ex1, ey1, rx, ry, cos, sin, cxx, cyy), q2 = pt(ex2, ey2, rx, ry, cos, sin, cxx, cyy), q3 = pt(c2, s2, rx, ry, cos, sin, cxx, cyy);
            p.cubicTo(q1[0], q1[1], q2[0], q2[1], q3[0], q3[1]);
            a += d;
        }
    }

    private static float[] pt(double ux, double uy, double rx, double ry, double cos, double sin, double cx, double cy) {
        double x = ux * rx, y = uy * ry;
        return new float[]{ (float) (cos * x - sin * y + cx), (float) (sin * x + cos * y + cy) };
    }

    private static double ang(double ux, double uy, double vx, double vy) {
        double dot = ux * vx + uy * vy, len = Math.sqrt((ux * ux + uy * uy) * (vx * vx + vy * vy));
        double a = Math.acos(Math.max(-1, Math.min(1, len == 0 ? 1 : dot / len)));
        return (ux * vy - uy * vx) < 0 ? -a : a;
    }
}
