package com.claudebridge.app.nh;

import android.content.Context;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.os.SystemClock;
import android.view.Display;

/**
 * 视差输入（逐条照搬网页 lib/tilt.js 的手机路）：陀螺仪角速度积分成偏移、按 2.6 秒时间常数缓慢回中，
 * 满偏 11°、tanh 软限幅、0.5°/s 死区；左右 = 绕屏幕竖轴、上下 = 绕屏幕横轴（维护者 12-06 的方向：往右转 x 正、上沿朝自己 y 正）。
 * 网页 devicemotion.rotationRate 的 alpha/beta/gamma 就是 Chromium 从 TYPE_GYROSCOPE 换成度/秒，这里直接读同一个传感器。
 * 没有陀螺仪的机器网页退回重力向量；原生这里只做陀螺仪那条（主路）。
 */
final class NhTilt implements SensorEventListener {
    interface Sink { void tilt(float x, float y); }
    private static final double GYRO_RANGE = 11, RECENTER = 2.6, DEG = 180 / Math.PI;

    private final SensorManager sm;
    private final Sensor gyro;
    private final Display display;
    private final Sink sink;
    private boolean on;
    private double turn, tip; private long lastT;

    NhTilt(Context ctx, Display display, Sink sink) {
        sm = (SensorManager) ctx.getSystemService(Context.SENSOR_SERVICE);
        gyro = sm == null ? null : sm.getDefaultSensor(Sensor.TYPE_GYROSCOPE);
        this.display = display;
        this.sink = sink;
    }

    void set(boolean want) {
        if (want == on || gyro == null) return;
        on = want;
        if (on) { lastT = 0; sm.registerListener(this, gyro, SensorManager.SENSOR_DELAY_GAME); }
        else sm.unregisterListener(this);
    }

    @Override public void onSensorChanged(SensorEvent e) {
        long now = SystemClock.uptimeMillis();
        double dt = lastT != 0 ? Math.min(0.1, (now - lastT) / 1000.0) : 0;
        lastT = now;
        if (dt == 0) return;
        double[] w = { e.values[0] * DEG, e.values[1] * DEG, e.values[2] * DEG };
        int rot = display == null ? 0 : display.getRotation();
        double[] right, up;   // 屏幕横轴、竖轴在机身坐标系里的方向（screenAxes）
        switch (rot) {
            case 1: right = new double[]{ 0, -1, 0 }; up = new double[]{ 1, 0, 0 }; break;
            case 2: right = new double[]{ -1, 0, 0 }; up = new double[]{ 0, -1, 0 }; break;
            case 3: right = new double[]{ 0, 1, 0 }; up = new double[]{ -1, 0, 0 }; break;
            default: right = new double[]{ 1, 0, 0 }; up = new double[]{ 0, 1, 0 };
        }
        double leak = Math.exp(-dt / RECENTER), lim = GYRO_RANGE * 2.5;
        turn = clamp((turn + dz(dot(w, up)) * dt) * leak, -lim, lim);
        tip = clamp((tip + dz(dot(w, right)) * dt) * leak, -lim, lim);
        if (Math.abs(turn) < 0.03) turn = 0;
        if (Math.abs(tip) < 0.03) tip = 0;
        sink.tilt((float) Math.tanh(turn / GYRO_RANGE), (float) Math.tanh(tip / GYRO_RANGE));
    }
    @Override public void onAccuracyChanged(Sensor s, int a) {}

    private static double dz(double v) { return Math.abs(v) < 0.5 ? 0 : v; }
    private static double dot(double[] a, double[] b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
    private static double clamp(double v, double lo, double hi) { return Math.max(lo, Math.min(hi, v)); }
}
