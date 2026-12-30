package com.claudebridge.app.nh;

/** 可直接用本地 JDK 和 android.jar 编译运行，无需设备进入高温状态。 */
public final class WallBudgetTest {
    public static void main(String[] args) {
        for (int level : new int[]{0, 1, 2, 3, 4, 5, 6, 2, 0}) {
            int active = WallBudget.fps(level, false, true);
            int idle = WallBudget.fps(level, false, false);
            int morph = WallBudget.fps(level, true, true);
            if (active != (level >= 3 ? 20 : level == 2 ? 30 : 60)
                    || idle != (level >= 3 ? 15 : level == 2 ? 20 : 30)
                    || morph != idle || WallBudget.fps(level, true, false) != idle
                    || 60 % active != 0 || 60 % idle != 0) throw new AssertionError(level);
        }
    }
}
