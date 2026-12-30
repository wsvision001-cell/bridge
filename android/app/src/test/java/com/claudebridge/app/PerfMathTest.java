package com.claudebridge.app;

import java.nio.charset.StandardCharsets;

/** 用本地 JDK 直接编译运行，不需要设备。 */
public final class PerfMathTest {
    private static void eq(Object got, Object want, String what) {
        if (!got.equals(want)) throw new AssertionError(what + "：得到 " + got + "，应为 " + want);
    }
    private static byte[] b(String s) { return s.getBytes(StandardCharsets.UTF_8); }

    public static void main(String[] args) {
        byte[] plain = b("8452 (RenderThread) S 1 2 3 4 5 6 7 8 9 10 6500 1927 0 0 20 0 1\n");
        eq(PerfMath.ticks(plain, plain.length), 8427L, "普通一行");
        eq(PerfMath.comm(plain, plain.length), "RenderThread", "线程名");
        byte[] odd = b("9 (a b) c) R 1 2 3 4 5 6 7 8 9 10 11 12 0");
        eq(PerfMath.ticks(odd, odd.length), 23L, "名字里带括号和空格");
        eq(PerfMath.comm(odd, odd.length), "a b) c", "带括号的线程名");
        byte[] cut = b("9 (x) R 1 2 3");
        eq(PerfMath.ticks(cut, cut.length), -1L, "读到半行");
        eq(PerfMath.ticks(b(""), 0), -1L, "空");

        eq(PerfMath.group("binder:27968_9"), "binder", "binder");
        eq(PerfMath.group("Thread-12"), "Thread", "Thread");
        eq(PerfMath.group("pool-3-thread-1"), "pool-thread", "线程池");
        eq(PerfMath.group("Chrome_InProcGp"), "Chrome_InProcGp", "原样");
        eq(PerfMath.group("123"), "123", "全是数字的不能并没了");

        PerfMath.Frames f = new PerfMath.Frames();
        f.add(5_000_000, 8_000_000, 2_000_000);
        f.add(9_000_000, 8_000_000, -1);
        f.add(40_000_000, 8_000_000, 3_000_000);
        f.add(90_000_000, 0, 0);
        eq(f.n + "/" + f.late + "/" + f.big, "4/2/1", "超时计数；没有截止时刻的不判");
        eq(f.gpu, 5_000_000L, "GPU 用时不收负数");
        eq(f.max, 90_000_000L, "最长一张");

        byte[] lines = b("{}\n{}\n{\"半");
        eq(PerfMath.wholeLines(lines, lines.length), 6, "只传到行尾");
        eq(PerfMath.wholeLines(b("abc"), 3), 0, "没写完的一行不传");
        System.out.println("PerfMathTest ok");
    }
}
