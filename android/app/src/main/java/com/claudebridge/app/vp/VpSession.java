package com.claudebridge.app.vp;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.Bundle;

import com.claudebridge.app.R;

/**
 * 系统媒体会话（android.media.session，不引 media3-session）：锁屏 / 通知栏的媒体卡、耳机线控、蓝牙按键都走它。
 * 卡片按系统自己的样子画（Android 13 起由系统按会话的播放状态与自定义动作排按钮），我们只给内容与动作：
 * −10 / 播放暂停 / +10（有下一个时多一颗下一个）。
 */
final class VpSession {
    static final String A_REW = "com.claudebridge.app.vp.REW10", A_FF = "com.claudebridge.app.vp.FF10",
            A_TOGGLE = "com.claudebridge.app.vp.TOGGLE", A_NEXT = "com.claudebridge.app.vp.NEXT",
            A_PREV = "com.claudebridge.app.vp.PREV", A_STOP = "com.claudebridge.app.vp.STOP";
    static final String CHANNEL = "bridge_media";

    interface Cb { void onMediaAction(String a); void onSeek(long ms); }

    final Context ctx;
    final MediaSession ms;
    private final Cb cb;
    private String title = "", sub = "";
    private Bitmap art;
    private boolean playing, hasNext, hasPrev;

    VpSession(Context ctx, Cb cb) {
        this.ctx = ctx.getApplicationContext();
        this.cb = cb;
        ms = new MediaSession(this.ctx, "BridgeVideo");
        ms.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { cb.onMediaAction(A_TOGGLE + ":play"); }
            @Override public void onPause() { cb.onMediaAction(A_TOGGLE + ":pause"); }
            @Override public void onStop() { cb.onMediaAction(A_STOP); }
            @Override public void onSeekTo(long pos) { cb.onSeek(pos); }
            @Override public void onSkipToNext() { cb.onMediaAction(A_NEXT); }
            @Override public void onSkipToPrevious() { cb.onMediaAction(A_PREV); }
            @Override public void onFastForward() { cb.onMediaAction(A_FF); }
            @Override public void onRewind() { cb.onMediaAction(A_REW); }
            @Override public void onCustomAction(String action, Bundle extras) { cb.onMediaAction(action); }
        });
        ms.setActive(true);
    }

    void meta(String title, String sub, long durMs, Bitmap art) {
        this.title = title == null ? "" : title; this.sub = sub == null ? "" : sub; this.art = art;
        MediaMetadata.Builder b = new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, this.title)
                .putString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE, this.title)
                .putString(MediaMetadata.METADATA_KEY_ARTIST, this.sub)
                .putString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE, this.sub);
        if (durMs > 0) b.putLong(MediaMetadata.METADATA_KEY_DURATION, durMs);
        if (art != null) { b.putBitmap(MediaMetadata.METADATA_KEY_ART, art); b.putBitmap(MediaMetadata.METADATA_KEY_DISPLAY_ICON, art); }
        try { ms.setMetadata(b.build()); } catch (Exception ignored) {}
    }

    void state(boolean playing, boolean buffering, long posMs, float speed, boolean hasNext, boolean hasPrev, String rewLabel, String ffLabel) {
        this.playing = playing; this.hasNext = hasNext; this.hasPrev = hasPrev;
        long actions = PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE
                | PlaybackState.ACTION_SEEK_TO | PlaybackState.ACTION_STOP | PlaybackState.ACTION_FAST_FORWARD | PlaybackState.ACTION_REWIND;
        if (hasNext) actions |= PlaybackState.ACTION_SKIP_TO_NEXT;
        if (hasPrev) actions |= PlaybackState.ACTION_SKIP_TO_PREVIOUS;
        PlaybackState.Builder b = new PlaybackState.Builder()
                .setActions(actions)
                .setState(buffering ? PlaybackState.STATE_BUFFERING : playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED, Math.max(0, posMs), playing ? speed : 0f)
                .addCustomAction(new PlaybackState.CustomAction.Builder(A_REW, rewLabel, R.drawable.vp_rew10).build())
                .addCustomAction(new PlaybackState.CustomAction.Builder(A_FF, ffLabel, R.drawable.vp_ff10).build());
        try { ms.setPlaybackState(b.build()); } catch (Exception ignored) {}
    }

    /** 通知（前台服务挂着它）：MediaStyle + 会话令牌，系统据此画媒体卡；13 以下由这里的三颗按钮画 */
    Notification notification(String channelName, String rewLabel, String ffLabel, String playLabel, String pauseLabel, String nextLabel) {
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26) {
            try {
                NotificationChannel ch = new NotificationChannel(CHANNEL, channelName, NotificationManager.IMPORTANCE_LOW);
                ch.setShowBadge(false);
                ch.setSound(null, null);
                nm.createNotificationChannel(ch);
            } catch (Exception ignored) {}
        }
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(ctx, CHANNEL) : new Notification.Builder(ctx);
        Intent open = new Intent(ctx, com.claudebridge.app.MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT);
        b.setSmallIcon(R.drawable.ic_stat_bridge)
                .setContentTitle(title)
                .setContentText(sub)
                .setLargeIcon(art)
                .setOngoing(playing)
                .setShowWhen(false)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setCategory(Notification.CATEGORY_TRANSPORT)
                .setContentIntent(PendingIntent.getActivity(ctx, 73010, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT))
                .setDeleteIntent(pi(A_STOP, 73016));
        b.addAction(new Notification.Action.Builder(android.graphics.drawable.Icon.createWithResource(ctx, R.drawable.vp_rew10), rewLabel, pi(A_REW, 73012)).build());
        b.addAction(new Notification.Action.Builder(android.graphics.drawable.Icon.createWithResource(ctx, playing ? R.drawable.vp_pause : R.drawable.vp_play), playing ? pauseLabel : playLabel, pi(A_TOGGLE, 73013)).build());
        b.addAction(new Notification.Action.Builder(android.graphics.drawable.Icon.createWithResource(ctx, R.drawable.vp_ff10), ffLabel, pi(A_FF, 73014)).build());
        if (hasNext) b.addAction(new Notification.Action.Builder(android.graphics.drawable.Icon.createWithResource(ctx, R.drawable.vp_next), nextLabel, pi(A_NEXT, 73015)).build());
        b.setStyle(new Notification.MediaStyle().setMediaSession(ms.getSessionToken()).setShowActionsInCompactView(0, 1, 2));
        return b.build();
    }

    PendingIntent pi(String action, int req) {
        Intent i = new Intent(ctx, VpActionReceiver.class).setAction(action).setPackage(ctx.getPackageName());
        return PendingIntent.getBroadcast(ctx, req, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    void release() {
        try { ms.setActive(false); ms.release(); } catch (Exception ignored) {}
    }
}
