package com.claudebridge.app.vp;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** 通知栏媒体卡、画中画小窗上的按钮（−10 / 播放暂停 / +10 / 下一个）点了，交给开着的播放器。 */
public final class VpActionReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context ctx, Intent intent) {
        VpController c = VpController.live;
        if (c == null || intent == null || intent.getAction() == null) return;
        c.onMediaAction(intent.getAction());
    }
}
