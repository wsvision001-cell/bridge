package com.claudebridge.app.nh;

/**
 * 动效原件，逐条照搬网页 lib/motion.js 与 lib/liquid/core.js 的算法与参数，保证手感一致：
 *   Spring       = motion.js spring()：质量-弹簧-阻尼，每帧按 240Hz 细分积分，掉帧封顶 64ms
 *   Curve        = motion.js springCurve()：把弹簧摊成 0→1 的时间曲线（h=1/1200，|x-1|<.002 且 |v|<.02 停），转场用
 *   ZSpring      = liquid/core.js Spring(x, z, k)：阻尼比 + 刚度写法（液态按压）
 *   Bezier       = CSS cubic-bezier
 */
final class NhMotion {
    private NhMotion() {}

    static final class Spring {
        double x, v, to, k, c, restDist, restVel;
        boolean alive;
        Spring(double k, double c) { this.k = k; this.c = c; }
        void start(double from, double to, double velocity, double restDist, double restVel) {
            x = from; this.to = to; v = velocity; this.restDist = restDist; this.restVel = restVel; alive = true;
        }
        /** dt 秒；返回是否还在动 */
        boolean step(double dt) {
            if (!alive) return false;
            dt = Math.min(0.064, dt);
            int n = Math.max(1, (int) Math.ceil(dt * 240));
            double h = dt / n;
            for (int i = 0; i < n; i++) {
                double a = -k * (x - to) - c * v;
                v += a * h; x += v * h;
            }
            if (Math.abs(x - to) < restDist && Math.abs(v) < restVel) { x = to; v = 0; alive = false; }
            return alive;
        }
    }

    static final class Curve {
        final float[] pts;   // 每 1/120 秒一个点，末尾补 1
        final double duration;   // 秒
        Curve(double stiffness, double damping) {
            double h = 1.0 / 1200, x = 0, v = 0, t = 0, last = 0;
            float[] buf = new float[512];
            int n = 0;
            buf[n++] = 0;
            while (t < 3) {
                double a = -stiffness * (x - 1) - damping * v;
                v += a * h; x += v * h; t += h;
                if (t - last >= 1.0 / 120) { if (n < buf.length - 1) buf[n++] = (float) x; last = t; }
                if (Math.abs(x - 1) < 0.002 && Math.abs(v) < 0.02) break;
            }
            buf[n++] = 1;
            pts = java.util.Arrays.copyOf(buf, n);
            duration = Math.round(t * 1000) / 1000.0;
        }
        /** CSS linear() 的求值：点在时间上均匀分布，点间线性插值 */
        float at(double sec) {
            if (sec <= 0) return 0;
            if (sec >= duration) return 1;
            double f = sec / duration * (pts.length - 1);
            int i = (int) f;
            double r = f - i;
            return (float) (pts[i] + (pts[Math.min(i + 1, pts.length - 1)] - pts[i]) * r);
        }
    }

    static final class ZSpring {
        double x, t, v, z, k;
        ZSpring(double x, double z, double k) { this.x = x; this.t = x; this.z = z; this.k = k; }
        void step(double dt) {
            double c = 2 * Math.sqrt(k) * z;
            v += (-k * (x - t) - c * v) * dt;
            x += v * dt;
        }
        void snap(double x) { this.x = this.t = x; v = 0; }
        boolean idle() { return Math.abs(x - t) < 1e-4 && Math.abs(v) < 1e-3; }
    }

    static final class Bezier {
        final double cx, bx, ax, cy, by, ay;
        Bezier(double x1, double y1, double x2, double y2) {
            cx = 3 * x1; bx = 3 * (x2 - x1) - cx; ax = 1 - cx - bx;
            cy = 3 * y1; by = 3 * (y2 - y1) - cy; ay = 1 - cy - by;
        }
        double sx(double t) { return ((ax * t + bx) * t + cx) * t; }
        double sy(double t) { return ((ay * t + by) * t + cy) * t; }
        double dx(double t) { return (3 * ax * t + 2 * bx) * t + cx; }
        double at(double x) {
            if (x <= 0) return 0;
            if (x >= 1) return 1;
            double t = x;
            for (int i = 0; i < 8; i++) {
                double e = sx(t) - x;
                if (Math.abs(e) < 1e-6) return sy(t);
                double d = dx(t);
                if (Math.abs(d) < 1e-6) break;
                t -= e / d;
            }
            double lo = 0, hi = 1; t = x;
            for (int i = 0; i < 30; i++) { double s = sx(t); if (Math.abs(s - x) < 1e-6) break; if (s < x) lo = t; else hi = t; t = (lo + hi) / 2; }
            return sy(t);
        }
    }

    static final Bezier EASE_OUT = new Bezier(0, 0, 0, 1);       // EASE.out：按下
    static final Bezier EASE_FADE = new Bezier(.4, 0, .6, 1);    // EASE.fade：纯透明度
    static final Bezier EASE_STD = new Bezier(.2, 0, 0, 1);      // EASE.std

    static float lerp(float a, float b, float t) { return a + (b - a) * t; }
}
