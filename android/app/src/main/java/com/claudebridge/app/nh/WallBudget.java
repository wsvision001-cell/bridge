package com.claudebridge.app.nh;

import android.os.PowerManager;

/** 只管月尘的出图间隔，独立于网页手势、玻璃位置更新和原生镜头的逐帧合成。 */
final class WallBudget {
    static int fps(int thermal, boolean morphing, boolean active) {
        // 取 60/120Hz 的公约数，避免在两个显示间隔之间反复跳动。
        if (thermal >= PowerManager.THERMAL_STATUS_SEVERE) return active && !morphing ? 20 : 15;
        if (thermal >= PowerManager.THERMAL_STATUS_MODERATE) return active && !morphing ? 30 : 20;
        return active && !morphing ? 60 : 30;
    }
}
