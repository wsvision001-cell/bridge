package com.claudebridge.app;

/** 性能监控里不碰安卓接口的那部分计算，本地 JDK 就能测（PerfMathTest）。 */
final class PerfMath {
    private PerfMath() {}

    /**
     * /proc/…/stat 一行：线程名与 CPU 时间（utime + stime，单位是时钟滴答）。
     * 线程名在括号里，自己也可能带空格和括号，所以从最后一个右括号往后数字段。认不出回 -1。
     */
    static long ticks(byte[] b, int n) {
        int p = lastParen(b, n);
        if (p < 0) return -1;
        int field = 0; long u = -1, cur = 0; boolean num = false;
        for (int i = p + 2; i <= n; i++) {
            int c = i < n ? b[i] : ' ';
            if (c == ' ' || c == '\n') {
                // 括号后第 0 个字段是状态，utime、stime 是第 11、12 个
                if (field == 11) u = num ? cur : -1;
                if (field == 12) return u < 0 || !num ? -1 : u + cur;
                field++; cur = 0; num = false;
            } else if (c >= '0' && c <= '9') { cur = cur * 10 + (c - '0'); num = true; }
        }
        return -1;
    }

    static String comm(byte[] b, int n) {
        int a = 0;
        while (a < n && b[a] != '(') a++;
        int z = lastParen(b, n);
        if (a >= n || z <= a) return "";
        return new String(b, a + 1, z - a - 1, java.nio.charset.StandardCharsets.UTF_8);
    }

    private static int lastParen(byte[] b, int n) {
        for (int i = n - 1; i >= 0; i--) if (b[i] == ')') return i;
        return -1;
    }

    /** 同一类线程并成一个名字：binder:123_4 → binder，Thread-12 → Thread，pool-3-thread-1 → pool-thread */
    static String group(String comm) {
        String s = comm.trim();
        if (s.isEmpty()) return "?";
        int c = s.indexOf(':');
        if (c > 0 && s.startsWith("binder")) return "binder";
        String t = s.replaceAll("[-_ ]?\\d+", "");
        return t.isEmpty() ? s : t;
    }

    /** 一段时间里的帧：多少张、超时多少张、最长一张、GPU 用时。时长都按纳秒进、毫秒出。 */
    static final class Frames {
        int n, late, big; long sum, gpu, max;
        void clear() { n = late = big = 0; sum = gpu = max = 0; }
        /** late = 错过这一帧的截止时刻；big = 超过两倍，肉眼能看出顿一下 */
        void add(long total, long deadline, long gpuNs) {
            n++; sum += total;
            if (gpuNs > 0) gpu += gpuNs;
            if (total > max) max = total;
            if (deadline > 0 && total > deadline) { late++; if (total > deadline * 2) big++; }
        }
    }

    /** 从 from 起不超过 cap 字节、并且停在行尾的那一段有多长；一整段里没有换行回 0（等它写完再传）。 */
    static int wholeLines(byte[] b, int n) {
        for (int i = n - 1; i >= 0; i--) if (b[i] == '\n') return i + 1;
        return 0;
    }
}
