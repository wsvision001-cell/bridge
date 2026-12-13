package com.claudebridge.app.vp;

/**
 * 弹簧：按固定小步积分（1/240 s），帧间隔忽长忽短时轨迹也不变。进度 x 从 0 走到 1（目标恒为 1）。
 * 搬自样稿 src/spring.js：交接、下滑退出、胶囊等形变都读它。
 * ramp（秒）：刚度在这段时间里从 0 爬到 k——松手后先稳住、再起步，第一帧不会猛地一跳。
 */
final class Spring {
    private static final double STEP = 1.0 / 240;
    double k, z, c, x, v, ramp, t;

    Spring() { set(300, 0.9, 0, 0, 0); }

    Spring set(double k, double z, double x, double v, double ramp) {
        this.k = k; this.z = z; this.c = 2 * z * Math.sqrt(k);
        this.x = x; this.v = v; this.ramp = ramp; this.t = 0;
        return this;
    }

    /** 推进 dt 秒；停稳在 1 时返回 true。 */
    boolean step(double dt) {
        for (double left = dt; left > 1e-9; left -= STEP) {
            double h = Math.min(STEP, left);
            double kk = k, cc = c;
            if (ramp > 0 && t < ramp) {
                double u = t / ramp;
                kk = k * u * u;
                cc = 2 * z * Math.sqrt(kk) + 12 * (1 - u);
            }
            t += h;
            v += (-kk * (x - 1) - cc * v) * h;
            x += v * h;
        }
        if (Math.abs(x - 1) < 1e-4 && Math.abs(v) < 1e-3) { x = 1; v = 0; return true; }
        return false;
    }

    static double clamp(double v, double a, double b) { return Math.max(a, Math.min(b, v)); }
    static double lerp(double a, double b, double t) { return a + (b - a) * t; }
}
