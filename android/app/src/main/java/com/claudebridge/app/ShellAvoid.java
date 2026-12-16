package com.claudebridge.app;

import android.graphics.RectF;

import java.util.ArrayList;
import java.util.List;

/**
 * 让路：话卡该待在哪、缩成多大。纯计算，不碰视图。
 *
 * 三档大小：CARD（整张卡）> LINE（收成一行）> BEAD（收成一粒珠子）；另有 KNOT（待命时摄像头孔下那一小段）。
 * 两个停靠位：TOP（状态栏下）/ BOTTOM（导航条或键盘上沿）。珠子另有三个横向位置：中、左、右。
 * 「要让开的区域」由调用方给：这一步的落点 / 滑动经过的条带 / 正在输入的框 / 待确认的对象。
 *
 * 候选按「动得最少」排：原地不动 → 原地收成一行 → 换到另一边 → 另一边收成一行 → 珠子横向挪 → 另一边的珠子。
 * 第一个不碰禁区的就用；全都碰，取重叠面积最小的那个。
 */
final class ShellAvoid {
    private ShellAvoid() {}
    static final int TOP = 0, BOTTOM = 1;
    static final int KNOT = 0, BEAD = 1, LINE = 2, CARD = 3;

    /** 尺寸（像素，由视图按屏幕密度算好传进来）。 */
    static final class Env {
        float W, top, bottom;            // 屏宽；状态栏下沿；导航条或键盘的上沿
        float cardX, lineH, bead, gap;   // 卡离屏幕左右的距离；一行的高；珠子直径；离停靠边的距离
        float knotW, knotH, knotCx, knotY;
    }
    static final class Place {
        int dock, tier, slot;
        Place(int d, int t, int s) { dock = d; tier = t; slot = s; }
        boolean same(Place o) { return o != null && dock == o.dock && tier == o.tier && slot == o.slot; }
    }

    static RectF rectFor(Env e, int dock, int tier, int slot, float wantH, float[] outRadius) {
        RectF r = new RectF();
        if (tier == KNOT) {
            r.set(e.knotCx - e.knotW / 2, e.knotY, e.knotCx + e.knotW / 2, e.knotY + e.knotH);
            if (outRadius != null) outRadius[0] = e.knotH / 2;
            return r;
        }
        if (tier == BEAD) {
            float x = slot < 0 ? e.cardX + e.gap / 2 : slot > 0 ? e.W - e.cardX - e.gap / 2 - e.bead : (e.W - e.bead) / 2;
            float y = dock == TOP ? e.top + e.gap : e.bottom - e.gap - e.bead;
            r.set(x, y, x + e.bead, y + e.bead);
            if (outRadius != null) outRadius[0] = e.bead / 2;
            return r;
        }
        float h = tier == LINE ? e.lineH : wantH;
        float y = dock == TOP ? e.top + e.gap : e.bottom - e.gap - h;
        r.set(e.cardX, y, e.W - e.cardX, y + h);
        if (outRadius != null) outRadius[0] = Math.min(e.lineH * 0.55f, h / 2);
        return r;
    }

    private static float overlap(RectF a, RectF z, float m) {
        float w = Math.min(a.right, z.right + m) - Math.max(a.left, z.left - m);
        float h = Math.min(a.bottom, z.bottom + m) - Math.max(a.top, z.top - m);
        return w > 0 && h > 0 ? w * h : 0;
    }

    /**
     * @param want 想要的大小（KNOT / BEAD / CARD）
     * @param lock 不许缩小（确认卡、输入条：缩了就没法用），只在两个停靠位里挑
     */
    static Place place(Env e, Place cur, int want, float wantH, List<RectF> hot, boolean lock, float margin) {
        if (want == KNOT) return new Place(TOP, KNOT, 0);
        int other = cur.dock == TOP ? BOTTOM : TOP;
        List<Place> cands = new ArrayList<>();
        int[] tiers = lock ? new int[] { CARD } : want == CARD ? new int[] { CARD, LINE } : new int[0];
        for (int t : tiers) cands.add(new Place(cur.dock, t, 0));
        for (int t : tiers) cands.add(new Place(other, t, 0));
        if (!lock) {
            // 珠子：先试现在的位置，再试离禁区远的那一侧
            float cx = e.W / 2;
            if (!hot.isEmpty()) { cx = 0; for (RectF z : hot) cx += z.centerX(); cx /= hot.size(); }
            int far = cx < e.W / 2 ? 1 : -1;
            int[] order = { cur.tier == BEAD ? cur.slot : 0, far, -far, 0 };
            for (int d : new int[] { cur.dock, other }) {
                boolean[] seen = new boolean[3];
                for (int s : order) { if (seen[s + 1]) continue; seen[s + 1] = true; cands.add(new Place(d, BEAD, s)); }
            }
        }
        Place best = null; float bestCost = Float.MAX_VALUE;
        for (Place c : cands) {
            RectF r = rectFor(e, c.dock, c.tier, c.slot, wantH, null);
            float cost = 0;
            for (RectF z : hot) cost += overlap(r, z, margin);
            if (cost == 0) return c;
            if (cost < bestCost) { bestCost = cost; best = c; }
        }
        return best != null ? best : new Place(cur.dock, want, 0);
    }
}
