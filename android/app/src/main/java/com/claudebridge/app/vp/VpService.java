package com.claudebridge.app.vp;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

/**
 * 原生视频播放器的前台服务（mediaPlayback）：播放器开着时挂前台，锁屏 / 回桌面（没进小窗）时照样出声，
 * 通知栏和锁屏上有媒体卡（卡片本身由 VpSession 按系统媒体会话画）。播放器关掉就停。
 * 只在 app 在前台、开始播放时拉起（Android 12 起后台拉不起前台服务），之后换内容只刷新通知。
 */
public final class VpService extends Service {
    static final int NID = 73011;
    private static volatile Notification pending;
    static volatile boolean running;

    static void show(Context ctx, Notification n) {
        pending = n;
        if (running) {
            try { ((NotificationManager) ctx.getSystemService(NOTIFICATION_SERVICE)).notify(NID, n); } catch (Exception ignored) {}
            return;
        }
        try {
            Intent i = new Intent(ctx, VpService.class);
            if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i); else ctx.startService(i);
        } catch (Exception ignored) { /* 后台拉不起：只少一张媒体卡，播放不受影响 */ }
    }

    static void stop(Context ctx) {
        pending = null;
        try { ctx.stopService(new Intent(ctx, VpService.class)); } catch (Exception ignored) {}
        try { ((NotificationManager) ctx.getSystemService(NOTIFICATION_SERVICE)).cancel(NID); } catch (Exception ignored) {}
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        Notification n = pending;
        if (n == null) { stopSelf(); return START_NOT_STICKY; }
        try {
            if (Build.VERSION.SDK_INT >= 29) startForeground(NID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            else startForeground(NID, n);
            running = true;
        } catch (Exception e) { stopSelf(); }
        return START_NOT_STICKY;
    }

    @Override public void onTaskRemoved(Intent rootIntent) {
        // 从最近任务里划掉 app：播放器跟着收（不留一个没人管的出声进程）
        VpController c = VpController.live;
        if (c != null) c.onMediaAction(VpSession.A_STOP);
        stopSelf();
    }

    @Override public void onDestroy() {
        running = false;
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE); else stopForeground(true);
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
