package com.claudebridge.app.vp;

import android.app.Activity;
import android.app.PendingIntent;
import android.app.RemoteAction;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Rect;
import android.graphics.RectF;
import android.media.AudioManager;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Base64;
import android.util.Log;
import android.util.Rational;
import android.view.Display;
import android.view.PixelCopy;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;

import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.ColorInfo;
import androidx.media3.common.Format;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.TrackSelectionOverride;
import androidx.media3.common.Tracks;
import androidx.media3.common.VideoSize;
import androidx.media3.common.text.Cue;
import androidx.media3.common.text.CueGroup;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.datasource.HttpDataSource;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.SeekParameters;
import androidx.media3.exoplayer.analytics.AnalyticsListener;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.extractor.DefaultExtractorsFactory;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 原生视频播放器（方案 B，样稿 native-video-player-demo，2026-12-11 维护者拍板五项全选 A）。
 * 网页把「文件地址、凭据、当前位置、当前帧、同目录列表、卡片矩形」交过来（AndroidStore.nvOpen），这里在 WebView 上面盖一层，
 * 从卡片矩形长到全屏，Media3 ExoPlayer 出画面到 SurfaceView（HDR10 / HLG 直通屏幕），关掉时缩回同一张卡片并把位置与当前帧交还网页。
 * 接口约定：docs/native-video-player.md。界面：VpView（形变、控件、手势），零件 W / Sheet / Panes，磨砂 Backdrop。
 * 系统层：VpSession（锁屏 / 通知栏媒体卡、线控）+ VpService（mediaPlayback 前台服务）；画中画由 MainActivity 按这里给的参数进。
 */
public final class VpController implements VpSession.Cb {
    /** MainActivity 实现：这些事归 Activity 管（网页、窗口、本地文件、下载器、画中画） */
    public interface Host {
        String t(String zh, String en);
        void js(String script);
        Uri localUri(String rel);
        /** 下载任务进度：{status(0 排队 1 下载中 2 完成 3 失败 4 取消), sent, total}；没有这个任务给 null */
        long[] download(String id);
        boolean pipSupported();
        void enterPip();
        void pipChanged();
        void haptic(String kind);
        void webVisible(boolean on);
        /** 0 = 还原（播放器关了）、1 = 播放器（系统栏照常、图标转白）、2 = 全屏（沉浸） */
        void systemUi(int mode);
        void orientation(boolean landscape);
    }

    static final String TAG = "BridgeVP";
    static volatile VpController live;

    final Activity act;
    final Host host;
    final float d;
    private final Handler h = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newFixedThreadPool(2, r -> { Thread t = new Thread(r, "vp-io"); t.setDaemon(true); return t; });

    VpView view;
    private ExoPlayer player;
    private VpSession session;

    // —— 这一次交接 ——
    static final class Sub { String label, url, lang, mime; }
    static final class Item {
        String key, name, local, poster, probe;
        String[] urls = new String[0], stream = new String[0];
        double dur; int w, h; long size;
        List<Sub> subs = new ArrayList<>();
        HashSet<String> acts = new HashSet<>();
        Bitmap posterBmp;
    }
    private String id = "";
    private final List<Item> items = new ArrayList<>();
    private int index;
    private Item cur;
    private Map<String, String> headers = new HashMap<>();
    private boolean open, closing, landedOnce;

    // —— 播放状态 ——
    private String quality = "orig";
    private int src;                 // 当前画质的第几条线路
    private boolean triedSmooth;     // 原画解不动已经自动换过流畅
    private double tOff;             // 流畅档：流从第几秒起（时间轴偏移）
    private double probeDur;
    private float baseRate = 1;
    private boolean loop, lp2x, userPaused, wantPlay = true, ended, errored, firstFrame, fsWanted;
    private boolean fs, pip, locked, ctlOn;
    private String hdr;              // "HDR10" / "HLG" / "Dolby Vision"；null = SDR
    private boolean hdrPass;         // 屏幕支持、真的直通
    private String vCodec = "", decoder = "", res = "";
    private float fps;
    private int subIdx = -1, subLast = 0;

    VpController(Activity act, Host host) {
        this.act = act; this.host = host;
        d = act.getResources().getDisplayMetrics().density;
    }
    public static VpController create(Activity act, Host host) { return new VpController(act, host); }

    String t(String zh, String en) { return host.t(zh, en); }
    public boolean isOpen() { return open; }
    boolean closing() { return closing; }

    // ———————————————————————————— 打开 ————————————————————————————
    /** UI 线程。参数见接口约定；不接（正在开 / 参数不对）返回 false，网页照旧自己播 */
    public boolean open(String json) {
        if (open) return false;
        JSONObject o;
        try { o = new JSONObject(json); } catch (Exception e) { return false; }
        JSONArray arr = o.optJSONArray("items");
        if (arr == null || arr.length() == 0) return false;
        items.clear();
        for (int i = 0; i < arr.length(); i++) {
            JSONObject it = arr.optJSONObject(i);
            if (it == null) continue;
            Item m = new Item();
            m.key = it.optString("key", ""); m.name = it.optString("name", "");
            m.urls = strs(it.optJSONArray("urls")); m.stream = strs(it.optJSONArray("stream"));
            m.local = it.optString("local", null); if (m.local != null && m.local.isEmpty()) m.local = null;
            m.poster = it.optString("poster", null); m.probe = it.optString("probe", null);
            m.dur = it.optDouble("dur", 0); if (Double.isNaN(m.dur)) m.dur = 0;
            m.w = it.optInt("w", 0); m.h = it.optInt("h", 0); m.size = it.optLong("size", 0);
            JSONArray ss = it.optJSONArray("subs");
            if (ss != null) for (int k = 0; k < ss.length(); k++) {
                JSONObject so = ss.optJSONObject(k); if (so == null) continue;
                Sub s = new Sub(); s.label = so.optString("label", ""); s.url = so.optString("url", ""); s.lang = so.optString("lang", null); s.mime = so.optString("mime", MimeTypes.TEXT_VTT);
                if (!s.url.isEmpty()) m.subs.add(s);
            }
            for (String a : strs(it.optJSONArray("acts"))) m.acts.add(a);
            if (m.urls.length == 0 && m.local == null && m.stream.length == 0) continue;
            items.add(m);
        }
        if (items.isEmpty()) return false;
        id = o.optString("id", "nv");
        index = Math.max(0, Math.min(items.size() - 1, o.optInt("index", 0)));
        headers = new HashMap<>();
        JSONObject hd = o.optJSONObject("headers");
        if (hd != null) for (java.util.Iterator<String> k = hd.keys(); k.hasNext(); ) { String n = k.next(); headers.put(n, hd.optString(n)); }
        baseRate = (float) o.optDouble("rate", 1); if (!(baseRate > 0)) baseRate = 1;
        loop = o.optBoolean("loop", false);
        quality = "smooth".equals(o.optString("quality")) ? "smooth" : "orig";
        wantPlay = o.optBoolean("play", true);
        fsWanted = o.optBoolean("fs", false);
        double t0 = Math.max(0, o.optDouble("t", 0));
        double resume = Math.max(0, o.optDouble("resume", 0));
        RectF rect = rectOf(o.optJSONObject("rect"));
        boolean cover = !"contain".equals(o.optString("fit", "cover"));
        float rr = o.optJSONObject("rect") != null ? (float) o.optJSONObject("rect").optDouble("r", 14) * d : 14 * d;

        ensureView();
        ensurePlayer();
        open = true; closing = false; landedOnce = false;
        live = this;
        userPaused = !wantPlay;
        cur = items.get(index);
        resetItemState();
        view.setAspect(aspectOf(cur));
        view.title.set(cur.name, null);
        load(t0, false);

        // 静帧：网页交过来的那一帧（同一时刻）；没有就用海报（缩略图多半已经在服务端缓存里，一两百毫秒）
        Bitmap frame = decodeDataUrl(o.optString("frame", null));
        if (frame != null) { stillAspect(frame); view.setStill(frame); startOpen(rect, rr, cover); }
        else {
            view.setStill(null);
            final boolean[] started = { false };
            Runnable go = () -> { if (!started[0] && open && !closing) { started[0] = true; startOpen(rect, rr, cover); } };
            loadPoster(cur, b -> { if (b != null && open && cur != null) { stillAspect(b); if (!started[0] || !firstFrame) view.setStill(b); } go.run(); });
            h.postDelayed(go, 140);   // 海报来得慢也别让点下去没反应
        }
        if (resume > 30 && t0 < 1) showResume(resume);
        emit("open", null);
        return true;
    }

    private void startOpen(RectF rect, float radius, boolean cover) {
        view.cur[VpView.OP] = 0; view.applyCur();   // 上一次收起时的样子别闪出来
        view.surface.setVisibility(view.still.getVisibility() == View.VISIBLE ? View.VISIBLE : View.INVISIBLE);
        view.setVisibility(View.VISIBLE);
        view.bringToFront();
        host.systemUi(1);
        view.rest = false; view.ctlOn = false; view.firstFrame = false;
        view.post(() -> {
            if (!open) return;
            double[] F = view.full();
            view.riding = wantPlay;
            if (rect != null && rect.width() > 4 && rect.height() > 4) {
                view.setNow(view.card(rect, radius, cover));
                view.morphTo("open", F, 240, 0.86, null, 0, null, () -> landed(true));
            } else {
                double[] A = F.clone(); A[VpView.OP] = 0; A[VpView.DIM] = 0;
                double s = 0.96, w = F[VpView.WW], hh = F[VpView.HH];
                A[VpView.X] = w * (1 - s) / 2; A[VpView.Y] = hh * (1 - s) / 2; A[VpView.WW] = w * s; A[VpView.HH] = hh * s;
                A[VpView.PX] = F[VpView.PX] * s + A[VpView.X]; A[VpView.PY] = F[VpView.PY] * s + A[VpView.Y]; A[VpView.PW] = F[VpView.PW] * s; A[VpView.PH] = F[VpView.PH] * s;
                view.setNow(A);
                view.morphTo("fade", F, 260, 1, null, 0, null, () -> landed(true));
            }
        });
    }

    /** 停稳在全屏（交接落地 / 下滑没拖够弹回来） */
    void landed(boolean first) {
        if (!open || closing) return;
        view.rest = true;
        view.panes(true);
        view.riding = false;
        ctlOn = true; view.ctlOn = true;
        if (first) {
            landedOnce = true;
            view.surface.setVisibility(View.VISIBLE);
            view.handIn();
            host.webVisible(false);
            // 原生第一帧出来前，画面是网页交过来的那一帧（同一个时间点，看不出交接）；落地就开播，高光随后亮起来
            if (!userPaused) h.postDelayed(() -> { if (open && !closing && !userPaused) play(); }, 140);
            if (fsWanted) { fsWanted = false; h.postDelayed(this::enterFs, 200); }
        } else if (!userPaused && player != null && !player.getPlayWhenReady() && !ended) play();
        syncPlayIcon(false);
        view.sync();
        armHide();
        host.pipChanged();
    }

    private void ensureView() {
        if (view != null) return;
        view = new VpView(this, act);
        act.addContentView(view, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        view.requestApplyInsets();
        view.sheet.listener = sheetListener;
        view.err.onRetry = this::retry;
        view.err.onSmooth = () -> { errored = false; view.errOn = false; view.err.setVisibility(View.GONE); setQuality("smooth"); };
        view.end.onReplay = () -> { ended = false; view.endOn = false; view.end.setVisibility(View.GONE); seekTo(0); play(); view.sync(); };
        view.end.onCancel = () -> { cdCancelled = true; stopCountdown(); view.end.replay(); };
        view.end.onNow = () -> { stopCountdown(); goItem(index + 1); };
        view.setAvail(view.bPip, host.pipSupported());
        view.setAvail(view.bLock, false);
    }

    // ———————————————————————————— 播放器 ————————————————————————————
    private final Runnable posTick = new Runnable() {
        @Override public void run() {
            if (!open) return;
            if (isPlaying()) emitPos();
            updateSession(false);
            h.postDelayed(this, 5000);
        }
    };

    private void ensurePlayer() {
        if (player != null) return;
        DefaultHttpDataSource.Factory http = new DefaultHttpDataSource.Factory()
                .setUserAgent("Bridge-Android/ExoPlayer")
                .setConnectTimeoutMs(8000).setReadTimeoutMs(20000)
                .setAllowCrossProtocolRedirects(true)
                .setDefaultRequestProperties(headers);
        DefaultDataSource.Factory ds = new DefaultDataSource.Factory(act, http);
        DefaultExtractorsFactory ex = new DefaultExtractorsFactory().setConstantBitrateSeekingEnabled(true);
        DefaultRenderersFactory rf = new DefaultRenderersFactory(act).setEnableDecoderFallback(true);
        player = new ExoPlayer.Builder(act, rf)
                .setMediaSourceFactory(new DefaultMediaSourceFactory(ds, ex))
                .setAudioAttributes(new AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build(), true)
                .setHandleAudioBecomingNoisy(true)
                .setWakeMode(C.WAKE_MODE_NETWORK)
                .build();
        player.addListener(listener);
        player.addAnalyticsListener(analytics);
        player.setVideoSurfaceView(view.surface);
        session = new VpSession(act, this);
        h.removeCallbacks(posTick);
        h.postDelayed(posTick, 5000);
    }

    private void resetItemState() {
        ended = false; errored = false; firstFrame = false; hdr = null; hdrPass = false; vCodec = ""; decoder = ""; res = ""; fps = 0;
        triedSmooth = false; src = 0; probeDur = 0; subIdx = -1; cdCancelled = false;
        stallReset(); hintCount = 0; hintAt = 0;
        if (view != null) {
            view.errOn = false; view.err.setVisibility(View.GONE);
            view.endOn = false; view.end.setVisibility(View.GONE);
            view.firstFrame = false;
            view.setSubtitle(null);
            view.setAvail(view.bCC, cur != null && !cur.subs.isEmpty());
            view.backdrop.reset();
        }
        if (cur != null && cur.probe != null) probe(cur);
    }

    private String[] sources() { return "smooth".equals(quality) ? cur.stream : (cur.urls.length > 0 || cur.local == null ? cur.urls : new String[]{ "local" }); }

    /** 按当前画质 / 线路装上这一项，从 t 秒起 */
    private void load(double t, boolean play) {
        if (player == null || cur == null) return;
        if ("smooth".equals(quality) && cur.stream.length == 0) quality = "orig";
        String[] ss = sources();
        if (ss.length == 0) { if (!"smooth".equals(quality) && cur.stream.length > 0) { quality = "smooth"; ss = cur.stream; } else { showError(t("没有能用的地址", "No playable address")); return; } }
        src = Math.max(0, Math.min(src, ss.length - 1));
        MediaItem.Builder b = new MediaItem.Builder();
        if ("smooth".equals(quality)) {
            tOff = Math.max(0, Math.round(t * 10) / 10.0);
            b.setUri(ss[src] + "&t=" + tOff).setMimeType(MimeTypes.VIDEO_MP4);
        } else {
            tOff = 0;
            Uri u = "local".equals(ss[src]) ? host.localUri(cur.local) : Uri.parse(ss[src]);
            if (u == null) { showError(t("本地文件打不开", "Local file unavailable")); return; }
            b.setUri(u);
            if (!cur.subs.isEmpty()) {
                List<MediaItem.SubtitleConfiguration> sl = new ArrayList<>();
                for (Sub s : cur.subs) sl.add(new MediaItem.SubtitleConfiguration.Builder(Uri.parse(s.url)).setMimeType(s.mime).setLanguage(s.lang).setLabel(s.label).build());
                b.setSubtitleConfigurations(sl);
            }
        }
        firstFrame = false;
        if (view != null) view.firstFrame = false;
        seekMark = SystemClock.uptimeMillis();
        player.setMediaItem(b.build(), "smooth".equals(quality) ? 0 : (long) (t * 1000));
        player.setPlaybackSpeed(lp2x ? 2f : baseRate);
        player.setRepeatMode(Player.REPEAT_MODE_OFF);
        player.prepare();
        player.setPlayWhenReady(play);
        applySubSelection();
        if (view != null) { view.setAvail(view.bCC, !cur.subs.isEmpty() && "orig".equals(quality)); view.sync(); }
    }

    double pos() {
        if (player == null) return 0;
        return ("smooth".equals(quality) ? tOff : 0) + Math.max(0, player.getCurrentPosition()) / 1000.0;
    }
    double dur() {
        if (cur == null) return 0;
        if (player != null && "orig".equals(quality)) { long d0 = player.getDuration(); if (d0 != C.TIME_UNSET && d0 > 0) return d0 / 1000.0; }
        return cur.dur > 0 ? cur.dur : probeDur;
    }
    double buffered() {
        if (player == null) return 0;
        return ("smooth".equals(quality) ? tOff : 0) + Math.max(0, player.getBufferedPosition()) / 1000.0;
    }
    double shownPos() { return scrubbing ? scrubT : pos(); }
    boolean isPlaying() { return player != null && player.getPlayWhenReady() && !ended && !errored; }

    void play() {
        if (player == null) return;
        if (ended) { replay(); return; }
        userPaused = false;
        if (player.getPlaybackState() == Player.STATE_IDLE) player.prepare();
        player.setPlayWhenReady(true);
        startService();
    }
    void pause() { if (player == null) return; userPaused = true; player.setPlayWhenReady(false); emitPos(); }
    void togglePlay() {
        if (errored) return;
        if (ended) { replay(); return; }
        if (isPlaying()) { pause(); showCtl(); } else { play(); armHide(); }
    }
    private void replay() { ended = false; view.endOn = false; view.end.setVisibility(View.GONE); stopCountdown(); seekTo(0); userPaused = false; player.setPlayWhenReady(true); view.sync(); }

    void seekTo(double t) {
        if (player == null) return;
        double D = dur();
        t = Math.max(0, D > 0 ? Math.min(D, t) : t);
        seekMark = SystemClock.uptimeMillis();
        if (ended && t < D - 0.5) { ended = false; view.endOn = false; view.end.setVisibility(View.GONE); stopCountdown(); view.sync(); }
        if ("smooth".equals(quality)) { boolean pw = player.getPlayWhenReady(); load(t, pw); return; }
        player.setSeekParameters(SeekParameters.EXACT);
        player.seekTo((long) (t * 1000));
    }

    void setQuality(String q) {
        if (q.equals(quality) || cur == null) return;
        if ("smooth".equals(q) && cur.stream.length == 0) return;
        double at = pos();
        boolean pw = player != null && player.getPlayWhenReady() || !userPaused;
        quality = q; src = 0;
        hint(false);
        stallReset();
        load(at, pw);
        refreshHdrTag();
        view.sheet.invalidateAll();
    }

    private void retry() {
        double at = pos() > 0.5 ? pos() : 0;
        errored = false; view.errOn = false; view.err.setVisibility(View.GONE);
        quality = "orig"; src = 0; triedSmooth = false;
        load(at, true);
        view.sync();
    }

    // —— 播放器事件 ——
    private final Player.Listener listener = new Player.Listener() {
        @Override public void onPlaybackStateChanged(int st) {
            if (st == Player.STATE_BUFFERING) onWaiting();
            else stallEnd(st == Player.STATE_READY);
            if (st == Player.STATE_ENDED) onEnded();
            if (st == Player.STATE_READY) { seekDone(); if (probeDur <= 0 && dur() <= 0) {} }
            syncPlayIcon(true);
            updateSession(true);
        }
        @Override public void onIsPlayingChanged(boolean playing) {
            if (playing && firstFrame && view.still.getVisibility() == View.VISIBLE) h.postDelayed(() -> { if (isPlaying()) view.dropStill(); }, 150);
            syncPlayIcon(true);
            view.setKeepScreenOn(playing);
            if (playing) { startService(); }
            else if (!scrubbing) emitPos();
            updateSession(true);
            host.pipChanged();
            if (playing && ctlOn) armHide();
        }
        @Override public void onPlayWhenReadyChanged(boolean pw, int reason) {
            if (!pw && reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY) { userPaused = true; showCtl(); }
            if (!pw && reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS) { userPaused = true; }
            syncPlayIcon(true);
        }
        @Override public void onRenderedFirstFrame() {
            seekDone();
            if (!firstFrame) {
                firstFrame = true;
                view.firstFrame = true;
                view.dropStill();
                rampHdr();
                view.sync();
            }
        }
        @Override public void onVideoSizeChanged(VideoSize vs) {
            if (vs.width > 0 && vs.height > 0) {
                float ar = vs.width * vs.pixelWidthHeightRatio / vs.height;
                view.setAspect(ar);
                res = vs.width + "×" + vs.height;
                host.pipChanged();
            }
        }
        @Override public void onTracksChanged(Tracks tracks) { readTracks(tracks); }
        @Override public void onCues(CueGroup cg) {
            StringBuilder sb = new StringBuilder();
            for (Cue c : cg.cues) if (c.text != null) { if (sb.length() > 0) sb.append('\n'); sb.append(c.text); }
            view.setSubtitle(sb.length() > 0 ? sb.toString() : null);
        }
        @Override public void onPlayerError(PlaybackException e) { onError(e); }
    };
    private final AnalyticsListener analytics = new AnalyticsListener() {
        @Override public void onVideoDecoderInitialized(EventTime et, String name, long initializedTimestampMs, long initializationDurationMs) { decoder = name; }
    };

    private void readTracks(Tracks tracks) {
        Format vf = null;
        for (Tracks.Group g : tracks.getGroups()) {
            if (g.getType() != C.TRACK_TYPE_VIDEO) continue;
            for (int i = 0; i < g.length; i++) if (g.isTrackSelected(i)) { vf = g.getTrackFormat(i); break; }
        }
        if (vf != null) {
            vCodec = codecLabel(vf);
            if (vf.frameRate > 0) fps = vf.frameRate;
            if (vf.width > 0) res = vf.width + "×" + vf.height;
            String kind = null;
            ColorInfo ci = vf.colorInfo;
            String codecs = vf.codecs == null ? "" : vf.codecs;
            if (MimeTypes.VIDEO_DOLBY_VISION.equals(vf.sampleMimeType) || codecs.startsWith("dvh") || codecs.startsWith("dva")) kind = "Dolby Vision";
            else if (ci != null && ci.colorTransfer == C.COLOR_TRANSFER_ST2084) kind = "HDR10";
            else if (ci != null && ci.colorTransfer == C.COLOR_TRANSFER_HLG) kind = "HLG";
            hdr = kind;
            refreshHdrTag();
        }
        if (!cur.subs.isEmpty()) applySubSelection();
    }

    private void refreshHdrTag() {
        hdrPass = hdr != null && "orig".equals(quality) && displaySupports(hdr);
        view.title.set(cur == null ? "" : cur.name, hdrPass ? hdr : null);
        if (hdrPass && !firstFrame) headroom(1f);
    }
    private void headroom(float v) {
        if (Build.VERSION.SDK_INT < 35) return;
        try { android.view.SurfaceView.class.getMethod("setDesiredHdrHeadroom", float.class).invoke(view.surface, v); } catch (Exception ignored) {}
    }

    private boolean displaySupports(String kind) {
        try {
            Display dsp = Build.VERSION.SDK_INT >= 30 ? act.getDisplay() : ((WindowManager) act.getSystemService(Context.WINDOW_SERVICE)).getDefaultDisplay();
            if (dsp == null) return false;
            Display.HdrCapabilities cap = dsp.getHdrCapabilities();
            if (cap == null) return false;
            int want = "HLG".equals(kind) ? Display.HdrCapabilities.HDR_TYPE_HLG : "Dolby Vision".equals(kind) ? Display.HdrCapabilities.HDR_TYPE_DOLBY_VISION : Display.HdrCapabilities.HDR_TYPE_HDR10;
            for (int t : cap.getSupportedHdrTypes()) if (t == want) return true;
            // 杜比视界 8.1 的底层就是 HDR10：屏幕只认 HDR10 也算直通
            if ("Dolby Vision".equals(kind)) for (int t : cap.getSupportedHdrTypes()) if (t == Display.HdrCapabilities.HDR_TYPE_HDR10) return true;
        } catch (Exception ignored) {}
        return false;
    }

    /** HDR 高光在第一帧后约 0.6 秒渐亮（安卓 15 的 SurfaceView.setDesiredHdrHeadroom；更早的系统直接亮） */
    private android.animation.ValueAnimator hdrA;
    private void rampHdr() {
        if (Build.VERSION.SDK_INT < 35 || !hdrPass) return;
        try {
            final java.lang.reflect.Method m = android.view.SurfaceView.class.getMethod("setDesiredHdrHeadroom", float.class);
            if (hdrA != null) hdrA.cancel();
            hdrA = android.animation.ValueAnimator.ofFloat(1f, 10f);
            hdrA.setDuration(600);
            hdrA.setInterpolator(W.DECEL);
            hdrA.addUpdateListener(a -> { try { m.invoke(view.surface, (float) a.getAnimatedValue()); } catch (Exception ignored) {} });
            hdrA.addListener(new android.animation.AnimatorListenerAdapter() {
                @Override public void onAnimationEnd(android.animation.Animator a) { try { m.invoke(view.surface, 0f); } catch (Exception ignored) {} }
            });
            m.invoke(view.surface, 1f);
            hdrA.start();
        } catch (Exception ignored) {}
    }

    private static String codecLabel(Format f) {
        String m = f.sampleMimeType == null ? "" : f.sampleMimeType, c = f.codecs == null ? "" : f.codecs;
        String base;
        switch (m) {
            case MimeTypes.VIDEO_H265: base = "HEVC"; break;
            case MimeTypes.VIDEO_H264: base = "H.264"; break;
            case MimeTypes.VIDEO_AV1: base = "AV1"; break;
            case MimeTypes.VIDEO_VP9: base = "VP9"; break;
            case MimeTypes.VIDEO_VP8: base = "VP8"; break;
            case MimeTypes.VIDEO_DOLBY_VISION: base = "Dolby Vision"; break;
            case MimeTypes.VIDEO_MPEG2: base = "MPEG-2"; break;
            case MimeTypes.VIDEO_MP4V: base = "MPEG-4"; break;
            default: base = m.startsWith("video/") ? m.substring(6).toUpperCase() : m;
        }
        if ("HEVC".equals(base) && (c.startsWith("hvc1.2") || c.startsWith("hev1.2"))) base += " Main10";
        else if ("HEVC".equals(base) && (c.startsWith("hvc1.1") || c.startsWith("hev1.1"))) base += " Main";
        return base;
    }

    private static int httpStatus(PlaybackException e) {
        Throwable c = e.getCause();
        for (int i = 0; i < 6 && c != null; i++, c = c.getCause()) {
            if (c instanceof HttpDataSource.InvalidResponseCodeException) {
                return ((HttpDataSource.InvalidResponseCodeException) c).responseCode;
            }
        }
        return 0;
    }
    private String httpErrorDetail(int status) {
        if (status == 404) return "HTTP 404 · " + t("未找到文件", "File not found");
        if (status == 401) return "HTTP 401 · " + t("登录状态已失效", "Authentication required");
        if (status == 403) return "HTTP 403 · " + t("无权访问此文件", "Access denied");
        if (status == 416) return "HTTP 416 · " + t("请求范围无效", "Range not satisfiable");
        if (status >= 500) return "HTTP " + status + " · " + t("服务器错误", "Server error");
        if (status > 0) return "HTTP " + status + " · " + t("请求失败", "Request failed");
        return t("服务器拒绝请求", "Server refused the request");
    }

    // —— 错误：换线路 → 原画解不动换流畅 → 失败页（写明哪一步） ——
    private void onError(PlaybackException e) {
        int hs = httpStatus(e);
        Log.w(TAG, "player error " + e.getErrorCodeName() + (hs > 0 ? " HTTP " + hs : "") + " " + e.getMessage());
        double at = pos();
        int code = e.errorCode;
        boolean net = code >= 2000 && code < 3000;
        String[] ss = sources();
        if (net && src + 1 < ss.length) { src++; load(at, !userPaused); return; }
        boolean decode = code >= 3000 && code < 5000;
        if ("orig".equals(quality) && cur.stream.length > 0 && !triedSmooth && (decode || net)) {
            triedSmooth = true; quality = "smooth"; src = 0;
            load(at, !userPaused);
            refreshHdrTag();
            return;
        }
        String detail;
        String codec = vCodec.isEmpty() ? "" : vCodec + " · ";
        switch (code) {
            case PlaybackException.ERROR_CODE_DECODER_INIT_FAILED: detail = codec + t("硬件解码器初始化失败", "Hardware decoder failed to start"); break;
            case PlaybackException.ERROR_CODE_DECODING_FAILED: detail = codec + t("解码失败", "Decoding failed"); break;
            case PlaybackException.ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES: detail = codec + t("超出这台设备的解码能力", "Beyond this device's decoder"); break;
            case PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED: detail = codec + t("格式不受支持", "Format not supported"); break;
            case PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED: case PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED: detail = t("文件格式无法解析", "Container can't be parsed"); break;
            case PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS: detail = httpErrorDetail(hs); break;
            case PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND: detail = t("文件不存在", "File not found"); break;
            default: detail = net ? t("网络连接失败", "Network connection failed") : e.getErrorCodeName();
        }
        showError(detail);
    }
    private void showError(String detail) {
        errored = true;
        view.errOn = true;
        boolean canSmooth = cur != null && cur.stream.length > 0 && !"smooth".equals(quality);
        view.err.set(t("视频加载失败", "Couldn't load video"), detail, canSmooth ? t("重试", "Retry") : null, canSmooth ? t("切换到流畅画质", "Switch to Smooth") : t("重试", "Retry"));
        if (!canSmooth) view.err.onSmooth = this::retry;
        else view.err.onSmooth = () -> { errored = false; view.errOn = false; view.err.setVisibility(View.GONE); setQuality("smooth"); view.sync(); };
        view.err.setVisibility(View.VISIBLE);
        view.err.bringToFront(); view.title.bringToFront(); view.more.bringToFront();
        hint(false);
        view.sync();
    }

    // —— 播完：循环 / 下一个倒计时 / 重播 ——
    private boolean cdCancelled;
    private int cdLeft;
    private final Runnable cdTick = new Runnable() {
        @Override public void run() {
            cdLeft--;
            if (cdLeft <= 0) { goItem(index + 1); return; }
            view.end.setCount(t(cdLeft + " 秒后播放", "Playing in " + cdLeft + " s"));
            h.postDelayed(this, 1000);
        }
    };
    private void onEnded() {
        if (loop) { seekTo(0); player.setPlayWhenReady(true); return; }
        ended = true;
        emitPos();
        // 拷下最后一帧垫在画面上：切后台再回来时画面层会被系统回收重建，播完状态下播放器不会重画，不垫就是一片黑
        capture(b -> { if (ended && open && b != null && b != (cur != null ? cur.posterBmp : null)) view.setStill(b); });
        view.endOn = true;
        ctlOn = false; view.ctlOn = false;
        int nx = nextIndex();
        if (nx >= 0 && !cdCancelled) {
            Item n = items.get(nx);
            cdLeft = 5;
            view.end.countdown(t("接下来", "Up next"), n.name, n.posterBmp, t("取消", "Cancel"), t("立即播放", "Play now"));
            view.end.setCount(t("5 秒后播放", "Playing in 5 s"));
            if (n.posterBmp == null) loadPoster(n, b -> { if (b != null) { view.end.thumb = b; view.end.invalidate(); } });
            h.removeCallbacks(cdTick); h.postDelayed(cdTick, 1000);
        } else view.end.replay();
        view.end.setVisibility(View.VISIBLE);
        view.end.bringToFront(); view.title.bringToFront(); view.more.bringToFront();
        view.sync();
    }
    private void stopCountdown() { h.removeCallbacks(cdTick); }
    private int nextIndex() { return index + 1 < items.size() ? index + 1 : -1; }

    /** 换到列表里的另一项（播完下一个、通知栏下一个 / 上一个） */
    void goItem(int i) {
        if (i < 0 || i >= items.size() || !open) return;
        stopCountdown();
        emitPos();
        index = i; cur = items.get(i);
        resetItemState();
        view.setAspect(aspectOf(cur));
        view.title.set(cur.name, null);
        stillAspect(cur.posterBmp);
        view.setStill(cur.posterBmp);
        if (cur.posterBmp == null) loadPoster(cur, b -> { if (b != null && cur != null) { stillAspect(b); if (!firstFrame) view.setStill(b); } });
        userPaused = false;
        load(0, true);
        hideResume();
        emit("item", null);
        updateSession(true);
        view.sync();
    }

    // —— 卡顿提示（同网页：只认播着播着自己停下来的等待；60 秒内 3 次或单次超过 6 秒才提示；露 10 秒自收；一次播放最多 2 次、间隔 3 分钟）——
    private static final long STALL_MIN = 600, STALL_LONG = 6000, STALL_WIN = 60000, SEEK_GRACE = 4000, HINT_GAP = 180000;
    private long stallAt, seekMark, hintAt;
    private final ArrayList<Long> stalls = new ArrayList<>();
    private int hintCount;
    private boolean hintOn;
    private final Runnable stallLong = () -> { if (stallAt > 0 && open) offerSmooth(); };
    private final Runnable hintOff = new Runnable() {
        @Override public void run() { if (stallAt > 0 && player != null && player.getPlaybackState() == Player.STATE_BUFFERING) h.postDelayed(this, 3000); else hint(false); }
    };
    private void onWaiting() {
        if (scrubbing || stallAt > 0 || !isPlaying() || lp2x || !"orig".equals(quality) || cur == null || cur.local != null && cur.urls.length == 0) return;
        long now = SystemClock.uptimeMillis();
        if (now - seekMark < SEEK_GRACE || !firstFrame) return;
        stallAt = now;
        h.removeCallbacks(stallLong); h.postDelayed(stallLong, STALL_LONG);
    }
    private void stallEnd(boolean recovered) {
        if (stallAt <= 0) return;
        long dur0 = SystemClock.uptimeMillis() - stallAt;
        stallAt = 0;
        h.removeCallbacks(stallLong);
        if (!recovered || dur0 < STALL_MIN) return;
        long now = SystemClock.uptimeMillis();
        stalls.add(now);
        while (!stalls.isEmpty() && now - stalls.get(0) > STALL_WIN) stalls.remove(0);
        if (stalls.size() >= 3) offerSmooth();
    }
    private void stallReset() { stallAt = 0; stalls.clear(); h.removeCallbacks(stallLong); }
    private void offerSmooth() {
        if (cur == null || cur.stream.length == 0 || !"orig".equals(quality) || hintOn) return;
        long now = SystemClock.uptimeMillis();
        if (hintCount >= 2 || (hintAt > 0 && now - hintAt < HINT_GAP)) return;
        hintCount++; hintAt = now;
        hint(true);
        h.removeCallbacks(hintOff); h.postDelayed(hintOff, 10000);
    }
    private void hint(boolean on) {
        hintOn = on;
        if (on) view.hint.set(null, t("当前网络较慢", "Network is slow"), t("切换到流畅画质", "Switch to Smooth"));
        boolean show = on && !errored && !ended && !lp2x && !locked && !pip && !topBusy();
        view.fade(view.hint, show, 1, 200, 200, 0, 0);
        view.sync();
    }
    private boolean topBusy() { return lp2x || scrubbing || levelOn; }

    // —— 拖进度（横滑与进度轨共用）：不等松手，画面跟着拖到的位置出帧；拖的时候悄悄停，松手续播 ——
    private boolean scrubbing, scrubHeld, seekPending;
    private double scrubT, scrubFrom, seekQueued = -1;
    private long seekAt;
    void scrubBegin() {
        if (scrubbing || player == null) return;
        scrubbing = true; scrubFrom = pos(); scrubT = scrubFrom;
        scrubHeld = player.getPlayWhenReady();
        if (scrubHeld) player.setPlayWhenReady(false);
        view.scrubbing = true;
        ctlOn = true; view.ctlOn = true;
        h.removeCallbacks(hideRun);
        hideResume();
        seekPill();
        view.sync();
        if (view.chipL.getVisibility() == View.VISIBLE || view.chipR.getVisibility() == View.VISIBLE) endSkip();
    }
    void scrubTo(double t) {
        if (!scrubbing) return;
        double D = dur();
        scrubT = Math.max(0, D > 0 ? Math.min(D, t) : t);
        seekPill();
        view.refreshTime();
        if (!"orig".equals(quality)) return;   // 流畅档要重开流：松手再跳
        if (!seekPending || SystemClock.uptimeMillis() - seekAt > 450) liveSeek(scrubT);
        else seekQueued = scrubT;
    }
    private void liveSeek(double t) {
        seekPending = true; seekQueued = -1; seekAt = SystemClock.uptimeMillis();
        player.setSeekParameters(cur.local != null && cur.urls.length == 0 ? SeekParameters.EXACT : SeekParameters.CLOSEST_SYNC);
        player.seekTo((long) (t * 1000));
    }
    private void seekDone() {
        if (!seekPending) return;
        seekPending = false;
        if (scrubbing && seekQueued >= 0) liveSeek(seekQueued);
    }
    double scrubTarget() { return scrubT; }
    void scrubEnd(double t) {
        if (!scrubbing) return;
        scrubbing = false;
        view.scrubbing = false;
        double D = dur();
        if (D > 0 && t >= D - 0.25) t = Math.max(0, D - 0.25);
        seekQueued = -1; seekPending = false;
        seekTo(t);
        if (scrubHeld && !userPaused) player.setPlayWhenReady(true);
        scrubHeld = false;
        view.fade(view.top, false, 1, 160, 160, 0, 0);
        view.sync();
        armHide();
    }
    boolean seekUi() { return scrubbing; }
    private void seekPill() {
        double D = dur(), dlt = scrubT - scrubFrom;
        view.top.seek(W.fmt(scrubT), W.fmt(D), (dlt >= 0 ? "+" : "−") + W.fmt(Math.abs(dlt)));
        view.fade(view.top, true, 1, 120, 160, 0, 0);
        if (hintOn) view.fade(view.hint, false, 1, 200, 200, 0, 0);
    }

    // —— 跳转胶囊（双击两侧 / 点 ±10 钮）：连击累计、最后一跳 800 ms 后收起 ——
    private int chipSide;
    private int chipAmt;
    private final Runnable chipEnd = this::endSkip;
    int chipSide() { return chipSide; }
    void skip(int side) {
        if (dur() <= 0 || errored) return;
        boolean more = chipSide == side;
        if (!more && chipSide != 0) chipOff(chipSide);
        chipAmt = more ? chipAmt + 10 : 10;
        chipSide = side;
        W.Chip chip = side < 0 ? view.chipL : view.chipR;
        if (chip.getVisibility() != View.VISIBLE) { chip.amt = chipAmt; chip.requestLayout(); }
        view.fade(chip, true, 1, 60, 240, 0, 0);
        chip.beat(chipAmt);
        view.sync();
        seekTo(pos() + side * 10);
        host.haptic("tick");
        h.removeCallbacks(chipEnd); h.postDelayed(chipEnd, 800);
    }
    private void chipOff(int side) { view.fade(side < 0 ? view.chipL : view.chipR, false, 1, 60, 240, 0, 0); }
    private void endSkip() { h.removeCallbacks(chipEnd); if (chipSide != 0) { chipOff(chipSide); chipSide = 0; view.postDelayed(view::sync, 260); } }
    void clusterSkip(int side) {
        boolean dbl = view.clusterTapIsDouble(side);
        skip(side);
        if (dbl) hideCtl(); else armHide();
    }

    // —— 长按 2× ——
    void longPress(boolean on) {
        if (player == null) return;
        lp2x = on;
        player.setPlaybackSpeed(on ? 2f : baseRate);
        view.lp2x = on;
        if (on) { hideCtl(); host.haptic("heavy"); view.top.rate("2×"); view.fade(view.top, true, 1, 200, 160, 0, 0); hint(false); }
        else view.fade(view.top, false, 1, 160, 160, 0, 0);
        view.sync();
    }

    // —— 全屏里左半亮度、右半音量 ——
    private boolean levelOn;
    private final Runnable levelOff = () -> { levelOn = false; view.fade(view.top, false, 1, 160, 160, 0, 0); };
    float bright() {
        float b = act.getWindow().getAttributes().screenBrightness;
        if (b >= 0) return b;
        try { return Settings.System.getInt(act.getContentResolver(), Settings.System.SCREEN_BRIGHTNESS) / 255f; } catch (Exception e) { return 0.5f; }
    }
    void setBright(float v) {
        v = Math.max(0.01f, Math.min(1f, v));
        WindowManager.LayoutParams lp = act.getWindow().getAttributes();
        lp.screenBrightness = v;
        act.getWindow().setAttributes(lp);
        level("brightness", v);
    }
    float volume() {
        AudioManager am = (AudioManager) act.getSystemService(Context.AUDIO_SERVICE);
        int max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
        return max > 0 ? am.getStreamVolume(AudioManager.STREAM_MUSIC) / (float) max : 0;
    }
    void setVolume(float v) {
        v = Math.max(0, Math.min(1, v));
        AudioManager am = (AudioManager) act.getSystemService(Context.AUDIO_SERVICE);
        int max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
        am.setStreamVolume(AudioManager.STREAM_MUSIC, Math.round(v * max), 0);
        level(v <= 0.001f ? "mute" : v < 0.5f ? "volumeLow" : "volumeHigh", v);
    }
    private void level(String icon, float v) {
        levelOn = true;
        h.removeCallbacks(levelOff);
        view.top.level(icon, v);
        view.fade(view.top, true, 1, 120, 160, 0, 0);
        if (hintOn) view.fade(view.hint, false, 1, 200, 200, 0, 0);
    }
    void levelDone() { h.removeCallbacks(levelOff); h.postDelayed(levelOff, 600); }

    // —— 控件显隐（播放中 3 秒自收；暂停、拖进度、菜单开着时保持）——
    private final Runnable hideRun = () -> { if (isPlaying() && !scrubbing && !view.sheet.isOpen()) hideCtl(); };
    void armHide() {
        h.removeCallbacks(hideRun);
        if (isPlaying() && !scrubbing && !view.sheet.isOpen()) h.postDelayed(hideRun, 3000);
    }
    void showCtl() { ctlOn = true; view.ctlOn = true; view.sync(); armHide(); }
    void hideCtl() { h.removeCallbacks(hideRun); ctlOn = false; view.ctlOn = false; view.sync(); }
    void toggleCtl() { if (ctlOn) hideCtl(); else showCtl(); }

    private void syncPlayIcon(boolean anim) {
        if (view == null || player == null) return;
        boolean busy = player.getPlaybackState() == Player.STATE_BUFFERING && player.getPlayWhenReady() && !scrubbing || (player.getPlaybackState() == Player.STATE_IDLE && open && !errored);
        String ic = isPlaying() || scrubHeld ? "pause" : "play";
        if (anim && view.rest) view.bM.swap(ic); else view.bM.jump(ic);
        view.bM.setBusy(busy && landedOnce);
        view.bM.setContentDescription(isPlaying() ? t("暂停", "Pause") : t("播放", "Play"));
    }

    // —— 续播提示「从 x:xx 继续」（8 秒自收）——
    private double resumeT;
    private final Runnable resumeOff = this::hideResume;
    private void showResume(double t) {
        resumeT = t;
        view.resumeTag.set("play", t("从 " + W.fmt(t) + " 继续", "Resume from " + W.fmt(t)), null);
        view.fade(view.resumeTag, true, 1, 200, 200, 0, 0);
        h.removeCallbacks(resumeOff); h.postDelayed(resumeOff, 8000);
    }
    private void hideResume() { h.removeCallbacks(resumeOff); if (view != null) view.fade(view.resumeTag, false, 1, 200, 200, 0, 0); }
    void doResume() { double t = resumeT; hideResume(); if (t > 0) { seekTo(t); play(); } }

    // —— 锁定（全屏时）：画面上什么都不留，点一下露出「点按解锁」——
    private final Runnable lockOff = () -> view.fade(view.lockTag, false, 1, 200, 200, 0, 0);
    void lock() {
        if (!fs) return;
        closeMenu();
        locked = true; view.locked = true;
        hideCtl();
        flashLock();
        host.pipChanged();
    }
    void flashLock() {
        view.lockTag.set("unlock", t("点按解锁", "Tap to unlock"), null);
        view.fade(view.lockTag, true, 1, 200, 200, 0, 0);
        h.removeCallbacks(lockOff); h.postDelayed(lockOff, 2600);
    }
    void unlock() { locked = false; view.locked = false; h.removeCallbacks(lockOff); view.fade(view.lockTag, false, 1, 160, 160, 0, 0); showCtl(); }

    // —— 全屏：瘦长竖屏 + 横片 → 转横屏；横屏、折叠屏内屏（高宽比 ≤ 1.3）、竖片 → 只进沉浸。全屏时多一颗锁定 ——
    void toggleFs() { if (fs) exitFs(); else enterFs(); }
    void enterFs() {
        if (!open || closing || fs) return;
        closeMenu();
        fs = true; view.fs = true; view.barsHidden = true;
        view.setAvail(view.bLock, true);
        view.bFs.setIcon("exitFullscreen");
        host.systemUi(2);
        int W0 = view.getWidth(), H0 = view.getHeight();
        if (H0 > 0 && H0 / (float) W0 > 1.3f && view.aspect > 1.05f) host.orientation(true);
        view.sync();
        armHide();
    }
    void exitFs() {
        if (!fs || locked) return;
        closeMenu();
        fs = false; view.fs = false; view.barsHidden = false;
        view.setAvail(view.bLock, false);
        view.bFs.setIcon("fullscreen");
        host.systemUi(1);
        host.orientation(false);
        view.sync();
        armHide();
    }

    // —— 画中画 ——
    void enterPip() { if (host.pipSupported() && open && !closing) host.enterPip(); }
    public boolean wantsAutoPip() { return open && !closing && view != null && view.rest && isPlaying() && !locked; }
    public Rational pipAspect() {
        float a = view == null ? 16 / 9f : view.aspect;
        a = Math.max(0.42f, Math.min(2.38f, a));
        return new Rational(Math.round(a * 1000), 1000);
    }
    public Rect pipSourceRect() { return view == null ? null : view.picOnScreen(); }
    public List<RemoteAction> pipActions() {
        List<RemoteAction> out = new ArrayList<>();
        if (Build.VERSION.SDK_INT < 26 || session == null) return out;
        boolean pl = isPlaying();
        out.add(new RemoteAction(android.graphics.drawable.Icon.createWithResource(act, com.claudebridge.app.R.drawable.vp_rew10), t("快退 10 秒", "Back 10 s"), t("快退 10 秒", "Back 10 s"), session.pi(VpSession.A_REW, 73022)));
        out.add(new RemoteAction(android.graphics.drawable.Icon.createWithResource(act, pl ? com.claudebridge.app.R.drawable.vp_pause : com.claudebridge.app.R.drawable.vp_play), pl ? t("暂停", "Pause") : t("播放", "Play"), pl ? t("暂停", "Pause") : t("播放", "Play"), session.pi(VpSession.A_TOGGLE, 73023)));
        out.add(new RemoteAction(android.graphics.drawable.Icon.createWithResource(act, com.claudebridge.app.R.drawable.vp_ff10), t("快进 10 秒", "Forward 10 s"), t("快进 10 秒", "Forward 10 s"), session.pi(VpSession.A_FF, 73024)));
        return out;
    }
    /** 进出画中画（MainActivity.onPictureInPictureModeChanged 转过来）；closed = 小窗被关掉 */
    public void onPip(boolean in, boolean closed) {
        if (!open) return;
        if (closed) { closeNow(); return; }
        pip = in;
        view.setPip(in);
        if (in) { closeMenu(); hideCtl(); hint(false); }
        else if (!closing) showCtl();
    }

    // —— 系统媒体卡 / 画中画按钮 / 线控 ——
    @Override public void onMediaAction(String a) {
        h.post(() -> {
            if (!open || a == null) return;
            if (a.startsWith(VpSession.A_TOGGLE)) {
                if (a.endsWith(":play")) play(); else if (a.endsWith(":pause")) pause(); else { if (isPlaying()) pause(); else play(); }
                if (!pip) showCtl();
            }
            else if (VpSession.A_REW.equals(a)) seekTo(pos() - 10);
            else if (VpSession.A_FF.equals(a)) seekTo(pos() + 10);
            else if (VpSession.A_NEXT.equals(a)) { if (nextIndex() >= 0) goItem(nextIndex()); }
            else if (VpSession.A_PREV.equals(a)) { if (index > 0) goItem(index - 1); else seekTo(0); }
            else if (VpSession.A_STOP.equals(a)) closeNow();
            host.pipChanged();
        });
    }
    @Override public void onSeek(long ms) { h.post(() -> { if (open) seekTo(ms / 1000.0); }); }

    private void startService() {
        if (session == null || !open) return;
        updateSession(true);
        VpService.show(act, notification());
    }
    private android.app.Notification notification() {
        return session.notification(t("媒体播放", "Media playback"), t("快退 10 秒", "Back 10 s"), t("快进 10 秒", "Forward 10 s"), t("播放", "Play"), t("暂停", "Pause"), t("下一个", "Next"));
    }
    private void updateSession(boolean notify) {
        if (session == null || cur == null || player == null) return;
        session.meta(cur.name, t("bridge · 视频", "bridge · Video"), (long) (dur() * 1000), cur.posterBmp);
        boolean buffering = player.getPlaybackState() == Player.STATE_BUFFERING;
        session.state(isPlaying(), buffering, (long) (pos() * 1000), lp2x ? 2f : baseRate, nextIndex() >= 0, index > 0, t("快退 10 秒", "Back 10 s"), t("快进 10 秒", "Forward 10 s"));
        if (notify && VpService.running) VpService.show(act, notification());
    }

    // ———————————————————————————— 菜单 ————————————————————————————
    void openMenu(String which) {
        if (cur == null) return;
        if ("subs".equals(which)) { toggleSubs(); return; }
        h.removeCallbacks(hideRun);
        ctlOn = true; view.ctlOn = true;
        List<Sheet.Row> rows = "gear".equals(which) ? gearRows() : moreRows();
        int hgt = Math.max(Sheet.heightOf(rows, d), maxSubHeight(which));
        view.sheet.show(which, rows, hgt);
        view.sheet.bringToFront();
        view.sync();
    }
    void closeMenu() { if (view != null && view.sheet.isOpen()) { view.sheet.close(); h.postDelayed(() -> { view.sync(); armHide(); }, 210); } }
    private int maxSubHeight(String which) {
        int m = 0;
        if ("gear".equals(which)) {
            m = Math.max(m, Sheet.heightOf(ratePage(), d));
            if (cur.stream.length > 0) m = Math.max(m, Sheet.heightOf(qualityPage(), d));
            if (!cur.subs.isEmpty()) m = Math.max(m, Sheet.heightOf(subsPage(), d));
        } else m = Math.max(m, Sheet.heightOf(infoPage(), d));
        return m;
    }
    private String qLabel(String q) {
        if ("smooth".equals(q)) return t("流畅", "Smooth") + " · SDR · 1080p";
        String dr = hdr != null ? (hdrPass ? hdr : "SDR") : "SDR";
        return t("原画", "Original") + " · " + dr + (res.isEmpty() ? "" : " · " + shortRes(res));
    }
    private static String shortRes(String r) {
        try { String[] p = r.split("×"); int w = Integer.parseInt(p[0]), hh = Integer.parseInt(p[1]); int s = Math.min(w, hh); return s >= 2000 ? "2160p" : s >= 1400 ? "1440p" : s >= 1000 ? "1080p" : s >= 700 ? "720p" : s + "p"; }
        catch (Exception e) { return r; }
    }
    private List<Sheet.Row> gearRows() {
        List<Sheet.Row> r = new ArrayList<>();
        Sheet.Row a = new Sheet.Row(Sheet.ITEM, "rate"); a.icon = "speed"; a.label = t("播放速度", "Speed"); a.value = Sheet.rateLabel(baseRate); a.chev = true; r.add(a);
        if (cur.stream.length > 0) { Sheet.Row q = new Sheet.Row(Sheet.ITEM, "quality"); q.icon = "quality"; q.label = t("画质", "Quality"); q.value = qLabel(quality); q.chev = true; r.add(q); }
        if (!cur.subs.isEmpty() && "orig".equals(quality)) { Sheet.Row s = new Sheet.Row(Sheet.ITEM, "subs"); s.icon = "subtitles"; s.label = t("字幕", "Subtitles"); s.value = subIdx >= 0 ? cur.subs.get(subIdx).label : t("关闭", "Off"); s.chev = true; r.add(s); }
        Sheet.Row l = new Sheet.Row(Sheet.TOGGLE, "loop"); l.icon = "loop"; l.label = t("循环播放", "Loop"); l.on = loop; r.add(l);
        return r;
    }
    private List<Sheet.Row> ratePage() {
        List<Sheet.Row> r = new ArrayList<>();
        r.add(new Sheet.Row(Sheet.BACK, "back"));
        Sheet.Row g = new Sheet.Row(Sheet.RATES, "rates"); g.rates = new float[]{ 0.5f, 0.75f, 1f, 1.25f, 1.5f, 2f }; g.rate = baseRate; r.add(g);
        return r;
    }
    private List<Sheet.Row> qualityPage() {
        List<Sheet.Row> r = new ArrayList<>();
        r.add(new Sheet.Row(Sheet.BACK, "back"));
        Sheet.Row o = new Sheet.Row(Sheet.OPT, "orig"); o.label = t("原画", "Original");
        String dr = hdr == null ? "SDR" : hdrPass ? hdr + t(" 直通屏幕", " to the display") : hdr + t(" 压成 SDR 显示", " shown as SDR");
        o.sub = dr + (res.isEmpty() ? "" : " · " + shortRes(res)) + (decoder.isEmpty() ? "" : " · " + (isHw(decoder) ? t("硬件解码", "Hardware decoding") : t("软件解码", "Software decoding")));
        o.checked = "orig".equals(quality); r.add(o);
        Sheet.Row s = new Sheet.Row(Sheet.OPT, "smooth"); s.label = t("流畅", "Smooth"); s.sub = "SDR · ≤1080p · 6 Mbps · " + t("服务端转码", "Server transcoded"); s.checked = "smooth".equals(quality); r.add(s);
        return r;
    }
    private List<Sheet.Row> subsPage() {
        List<Sheet.Row> r = new ArrayList<>();
        r.add(new Sheet.Row(Sheet.BACK, "back"));
        Sheet.Row off = new Sheet.Row(Sheet.OPT, "-1"); off.label = t("关闭", "Off"); off.checked = subIdx < 0; r.add(off);
        for (int i = 0; i < cur.subs.size(); i++) { Sheet.Row s = new Sheet.Row(Sheet.OPT, String.valueOf(i)); s.label = cur.subs.get(i).label; s.checked = subIdx == i; r.add(s); }
        return r;
    }
    private List<Sheet.Row> moreRows() {
        List<Sheet.Row> r = new ArrayList<>();
        Sheet.Row hd = new Sheet.Row(Sheet.HEAD, "head"); hd.label = cur.name; hd.value = metaLine(); r.add(hd);
        Sheet.Row info = new Sheet.Row(Sheet.ITEM, "info"); info.icon = "info"; info.label = t("文件信息", "File info"); info.chev = true; r.add(info);
        if (cur.acts.contains("download")) { Sheet.Row dl = new Sheet.Row(Sheet.DL, "download"); dl.icon = "download"; dl.label = t("下载到手机", "Download to phone"); applyDl(dl); r.add(dl); }
        if (cur.acts.contains("share")) { Sheet.Row s = new Sheet.Row(Sheet.ITEM, "share"); s.icon = "share"; s.label = t("分享", "Share"); r.add(s); }
        if (cur.acts.contains("openWith")) { Sheet.Row s = new Sheet.Row(Sheet.ITEM, "openWith"); s.icon = "openWith"; s.label = t("打开方式…", "Open with…"); r.add(s); }
        if (cur.acts.contains("reveal")) { Sheet.Row s = new Sheet.Row(Sheet.ITEM, "reveal"); s.icon = "folder"; s.label = t("在文件管理器中显示", "Show in file manager"); r.add(s); }
        return r;
    }
    private String metaLine() {
        StringBuilder sb = new StringBuilder();
        if (!vCodec.isEmpty()) sb.append(vCodec);
        if (!res.isEmpty()) { if (sb.length() > 0) sb.append(" · "); sb.append(res); }
        if (cur.size > 0) { if (sb.length() > 0) sb.append(" · "); sb.append(size(cur.size)); }
        return sb.toString();
    }
    private List<Sheet.Row> infoPage() {
        List<Sheet.Row> r = new ArrayList<>();
        r.add(new Sheet.Row(Sheet.BACK, "back"));
        Sheet.Row kv = new Sheet.Row(Sheet.KV, "kv");
        boolean sm = "smooth".equals(quality);
        String dr = sm ? t("SDR · 服务端转码", "SDR · transcoded") : hdr == null ? "SDR" : hdrPass ? hdr + t(" · 直通屏幕", " · to display") : hdr + t(" · 压成 SDR", " · shown as SDR");
        long br = cur.size > 0 && dur() > 0 ? (long) (cur.size * 8 / dur()) : 0;
        kv.kv = new String[][]{
                { t("编码", "Codec"), sm ? "H.264" : (vCodec.isEmpty() ? "—" : vCodec), "mono" },
                { t("动态范围", "Dynamic range"), dr },
                { t("分辨率", "Resolution"), (sm ? "≤1920×1080" : (res.isEmpty() ? "—" : res)) + (fps > 0 ? " · " + fpsLabel(fps) : ""), "mono" },
                { t("码率", "Bitrate"), sm ? "6 Mbps" : (br > 0 ? mbps(br) : "—"), "mono" },
                { t("大小", "Size"), cur.size > 0 ? size(cur.size) : "—", "mono" },
                { t("解码器", "Decoder"), decoder.isEmpty() ? "—" : decoder, "mono" },
        };
        r.add(kv);
        return r;
    }
    private static boolean isHw(String dec) { String s = dec.toLowerCase(); return !(s.startsWith("omx.google.") || s.startsWith("c2.android.")); }
    private static String fpsLabel(float f) { return (Math.abs(f - Math.round(f)) < 0.01 ? String.valueOf(Math.round(f)) : String.format(java.util.Locale.US, "%.2f", f)) + " fps"; }
    private static String mbps(long bps) { double m = bps / 1e6; return (m >= 10 ? String.valueOf(Math.round(m)) : String.format(java.util.Locale.US, "%.1f", m)) + " Mbps"; }
    private static String size(long b) {
        if (b >= 1L << 30) return String.format(java.util.Locale.US, "%.2f GB", b / (double) (1L << 30));
        if (b >= 1L << 20) return String.format(java.util.Locale.US, "%.1f MB", b / (double) (1L << 20));
        return Math.max(1, b / 1024) + " KB";
    }

    private final Sheet.Listener sheetListener = new Sheet.Listener() {
        @Override public void onRow(String menu, String page, Sheet.Row row, int cell) {
            if ("gear".equals(menu)) {
                if (page.isEmpty()) {
                    switch (row.id) {
                        case "rate": view.sheet.goSub("rate", t("播放速度", "Speed"), ratePage()); break;
                        case "quality": view.sheet.goSub("quality", t("画质", "Quality"), qualityPage()); break;
                        case "subs": view.sheet.goSub("subs", t("字幕", "Subtitles"), subsPage()); break;
                        case "loop": loop = !loop; view.sheet.refresh(gearRows(), null, null); break;
                    }
                } else if ("rate".equals(page) && cell >= 0) {
                    setRate(row.rates[cell]); view.sheet.refresh(gearRows(), ratePage(), t("播放速度", "Speed")); view.sheet.goBack();
                } else if ("quality".equals(page)) {
                    setQuality(row.id); view.sheet.refresh(gearRows(), qualityPage(), t("画质", "Quality")); view.sheet.goBack();
                } else if ("subs".equals(page)) {
                    selectSub(Integer.parseInt(row.id)); view.sheet.refresh(gearRows(), subsPage(), t("字幕", "Subtitles")); view.sheet.goBack();
                }
            } else if ("more".equals(menu)) {
                if (page.isEmpty()) {
                    switch (row.id) {
                        case "info": view.sheet.goSub("info", t("文件信息", "File info"), infoPage()); break;
                        case "download": if (dlState == 0 || dlState == 3) { dlState = 1; dlProg = -1; act("download"); view.sheet.refresh(moreRows(), null, null); } break;
                        case "share": case "openWith": closeMenu(); act(row.id); break;
                        case "reveal": closeMenu(); revealAfterClose = true; close(null); break;
                    }
                }
            }
        }
        @Override public void onClosed() { view.sync(); armHide(); }
    };

    private void setRate(float r) {
        baseRate = Math.max(0.25f, Math.min(4f, r));
        if (player != null && !lp2x) player.setPlaybackSpeed(baseRate);
        updateSession(false);
    }

    // —— 字幕 ——
    private void toggleSubs() { selectSub(subIdx >= 0 ? -1 : Math.max(0, Math.min(cur.subs.size() - 1, subLast))); }
    private void selectSub(int i) { subIdx = i; if (i >= 0) subLast = i; applySubSelection(); }
    private void applySubSelection() {
        if (player == null || cur == null) return;
        androidx.media3.common.TrackSelectionParameters.Builder b = player.getTrackSelectionParameters().buildUpon();
        if (subIdx < 0 || cur.subs.isEmpty()) { b.setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true); view.setSubtitle(null); }
        else {
            b.setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false).clearOverridesOfType(C.TRACK_TYPE_TEXT);
            String want = cur.subs.get(subIdx).label;
            for (Tracks.Group g : player.getCurrentTracks().getGroups()) {
                if (g.getType() != C.TRACK_TYPE_TEXT) continue;
                Format f = g.getTrackFormat(0);
                if (want != null && want.equals(f.label)) { b.setOverrideForType(new TrackSelectionOverride(g.getMediaTrackGroup(), 0)); break; }
            }
        }
        player.setTrackSelectionParameters(b.build());
    }

    // —— ⋮ 里的文件操作交给网页（下载走网页那条，传输面板里有记录）——
    private int dlState;   // 0 无 1 下载中 2 已保存 3 失败
    private float dlProg = -1;
    private String dlTask;
    private boolean revealAfterClose;
    private void act(String a) { emit("act", "\"act\":" + JSONObject.quote(a)); }
    private void applyDl(Sheet.Row r) {
        r.dl = dlState; r.prog = dlProg;
        r.value = dlState == 2 ? t("已保存", "Saved") : dlState == 3 ? t("下载失败", "Download failed") : null;
    }
    private final Runnable dlPoll = new Runnable() {
        @Override public void run() {
            if (dlTask == null || !open) return;
            long[] s = host.download(dlTask);
            if (s == null) { h.postDelayed(this, 500); return; }
            dlProg = s[2] > 0 ? Math.min(1f, s[1] / (float) s[2]) : -1;
            if (s[0] == 2) dlState = 2; else if (s[0] == 3 || s[0] == 4) dlState = 3;
            if (view.sheet.isOpen() && "more".equals(view.sheet.menu) && view.sheet.page().isEmpty()) view.sheet.refresh(moreRows(), null, null);
            if (dlState == 1) h.postDelayed(this, 400);
        }
    };

    // ———————————————————————————— 收起 ————————————————————————————
    /** 返回：菜单 → 锁定提示 → 退全屏 → 缩回卡片。消费了返回 true */
    public boolean onBack() {
        if (!open) return false;
        if (closing) return true;
        if (view.sheet.isOpen()) { if (!view.sheet.page().isEmpty()) view.sheet.goBack(); else closeMenu(); return true; }
        if (locked) { flashLock(); return true; }
        if (fs) { exitFs(); return true; }
        close(null);
        return true;
    }
    void back() { onBack(); }

    void onDragStart() {
        closeMenu(); hideCtl(); hint(false); endSkip();
        if (lp2x) longPress(false);
    }

    private double[] closeVel;
    private boolean rectWaiting;
    private final Runnable rectTimeout = () -> { if (rectWaiting) { rectWaiting = false; finishClose(null, 14 * VpController.this.d, true); } };

    /** 缩回卡片：先停、拷下当前帧交给网页（卡片当场换成它），等网页回卡片矩形（最多 180 ms），再缩过去 */
    void close(double[] vel) {
        if (!open || closing) return;
        if (fs) {
            locked = false; view.locked = false;
            exitFs();
            closing = true;
            h.postDelayed(() -> { closing = false; close(vel); }, 450);
            return;
        }
        closing = true;
        closeVel = vel;
        h.removeCallbacks(hideRun);
        closeMenu();
        if (lp2x) longPress(false);
        if (scrubbing) scrubEnd(scrubT);
        if (fs) { fs = false; view.fs = false; view.barsHidden = false; host.orientation(false); }
        hint(false); endSkip(); hideResume();
        ctlOn = false; view.ctlOn = false;
        view.rest = false;
        view.panes(false);
        view.sync();
        if (player != null) player.setPlayWhenReady(false);
        host.webVisible(true);
        host.systemUi(1);
        capture(frame -> {
            if (!open) return;
            String data = frame == null ? null : jpeg(frame);
            emit("closing", "\"t\":" + num(pos()) + ",\"dur\":" + num(dur()) + ",\"ended\":" + ended + (data != null ? ",\"frame\":" + JSONObject.quote(data) : ""));
            rectWaiting = true;
            h.removeCallbacks(rectTimeout); h.postDelayed(rectTimeout, 180);
        });
    }

    /** 网页回了卡片矩形（或 null） */
    public void onRect(String rid, String json) {
        if (!rectWaiting || !id.equals(rid)) return;
        rectWaiting = false;
        h.removeCallbacks(rectTimeout);
        RectF r = null; float rad = 14 * d; boolean cover = true;
        try {
            if (json != null && !"null".equals(json)) {
                JSONObject o = new JSONObject(json);
                r = rectOf(o);
                rad = (float) o.optDouble("r", 14) * d;
                cover = !"contain".equals(o.optString("fit", "cover"));
            }
        } catch (Exception ignored) {}
        finishClose(r, rad, cover);
    }

    private void finishClose(RectF r, float rad, boolean cover) {
        if (!open) return;
        if (r != null && r.width() > 4 && r.height() > 4 && r.bottom > 0 && r.top < view.getHeight()) {
            double[] B = view.card(r, rad, cover);
            view.morphTo("close", B, 320, 0.96, closeVel, closeVel != null ? 0.12 : 0, this::closed);
        } else {
            // 没有卡片：原地淡出、略缩（同网页查看器的 vw-out）
            double[] B = view.cur.clone();
            double k = 0.98, w = B[VpView.WW], hh = B[VpView.HH];
            B[VpView.X] += w * (1 - k) / 2; B[VpView.Y] += hh * (1 - k) / 2; B[VpView.WW] = w * k; B[VpView.HH] = hh * k;
            B[VpView.PX] = B[VpView.X] + (view.cur[VpView.PX] - view.cur[VpView.X]) * k; B[VpView.PY] = B[VpView.Y] + (view.cur[VpView.PY] - view.cur[VpView.Y]) * k;
            B[VpView.PW] *= k; B[VpView.PH] *= k;
            B[VpView.OP] = 0; B[VpView.DIM] = 0;
            view.morphTo("close", B, 420, 1, null, 0, this::closed);
        }
    }

    /** 画中画小窗被关掉、通知栏划掉、进程要收：不演动画，当场收 */
    void closeNow() {
        if (!open) return;
        closing = true;
        if (player != null) player.setPlayWhenReady(false);
        capture(frame -> {
            String data = frame == null ? null : jpeg(frame);
            emit("closing", "\"t\":" + num(pos()) + ",\"dur\":" + num(dur()) + ",\"ended\":" + ended + (data != null ? ",\"frame\":" + JSONObject.quote(data) : ""));
            closed();
        });
    }

    private void closed() {
        if (!open) return;
        double t0 = pos(), d0 = dur();
        boolean e0 = ended;
        int idx = index; String key = cur != null ? cur.key : "";
        open = false; closing = false; rectWaiting = false;
        h.removeCallbacksAndMessages(null);
        if (hdrA != null) hdrA.cancel();
        view.stopMorph();
        view.setVisibility(View.GONE);
        view.setKeepScreenOn(false);
        view.rest = false; view.locked = false; view.fs = false; view.pip = false; view.errOn = false; view.endOn = false;
        locked = false; fs = false; pip = false; scrubbing = false; lp2x = false;
        view.backdrop.setActive(false);
        if (player != null) { player.stop(); player.clearMediaItems(); }
        VpService.stop(act);
        if (session != null) { session.release(); session = null; }
        if (player != null) { player.release(); player = null; }
        WindowManager.LayoutParams lp = act.getWindow().getAttributes();
        if (lp.screenBrightness >= 0) { lp.screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE; act.getWindow().setAttributes(lp); }
        host.orientation(false);
        host.systemUi(0);
        host.webVisible(true);
        live = null;
        String extra = "\"t\":" + num(t0) + ",\"dur\":" + num(d0) + ",\"ended\":" + e0;
        emitRaw("closed", idx, key, extra);
        if (revealAfterClose) { revealAfterClose = false; emitRaw("act", idx, key, "\"act\":\"reveal\""); }
        dlState = 0; dlTask = null; dlProg = -1;
        host.pipChanged();
        // 视图留着复用（下次打开不再建），播放器每次新建（换项时状态干净）
    }

    /** 网页要求关（页面重载 / 退出登录） */
    public void closeFromWeb(String rid) { if (open && id.equals(rid)) close(null); }

    /** 网页回复 act（下载任务 id 等） */
    public void onReply(String rid, String json) {
        if (!open || !id.equals(rid)) return;
        try {
            JSONObject o = new JSONObject(json);
            String err = o.optString("error", "");
            if (!"download".equals(o.optString("act")) && !err.isEmpty()) { note("error", err); return; }
            if ("download".equals(o.optString("act"))) {
                String task = o.optString("dl", "");
                if (!task.isEmpty()) { dlTask = task; dlState = 1; h.removeCallbacks(dlPoll); h.post(dlPoll); }
                else { dlState = 3; }
                if (view.sheet.isOpen()) view.sheet.refresh(moreRows(), null, null);
            }
        } catch (Exception ignored) {}
    }

    /** 顶部一枚提示（操作没做成的原因），2.4 秒自收 */
    private final Runnable noteOff = () -> { if (!scrubbing && !lp2x && !levelOn) view.fade(view.top, false, 1, 160, 160, 0, 0); };
    private void note(String icon, String text) {
        if (view == null || !open) return;
        view.top.note(icon, text);
        view.fade(view.top, true, 1, 160, 160, 0, 0);
        h.removeCallbacks(noteOff); h.postDelayed(noteOff, 2400);
    }

    // —— Activity 生命周期 ——
    public void onStop() { /* 锁屏 / 回桌面没进小窗：照样出声（前台服务挂着），画面交给系统 */ }
    public void onStart() { if (open && view != null) view.sync(); }
    public void release() {
        if (open) closeNow();
        if (view != null) view.release();
        io.shutdownNow();
    }

    // ———————————————————————————— 工具 ————————————————————————————
    private void emit(String type, String extra) { emitRaw(type, index, cur != null ? cur.key : "", extra); }
    private void emitRaw(String type, int idx, String key, String extra) {
        String detail = "{\"type\":" + JSONObject.quote(type) + ",\"id\":" + JSONObject.quote(id) + ",\"index\":" + idx + ",\"key\":" + JSONObject.quote(key == null ? "" : key) + (extra != null ? "," + extra : "") + "}";
        host.js("try{window.dispatchEvent(new CustomEvent('bridge-nv',{detail:" + detail + "}))}catch(e){}");
    }
    private void emitPos() {
        if (!open || cur == null || player == null) return;
        emit("pos", "\"t\":" + num(pos()) + ",\"dur\":" + num(dur()) + ",\"playing\":" + isPlaying());
    }
    private static String num(double v) { return Double.isNaN(v) || Double.isInfinite(v) ? "0" : String.format(java.util.Locale.US, "%.3f", v); }

    private static String[] strs(JSONArray a) {
        if (a == null) return new String[0];
        List<String> out = new ArrayList<>();
        for (int i = 0; i < a.length(); i++) { String s = a.optString(i, ""); if (!s.isEmpty()) out.add(s); }
        return out.toArray(new String[0]);
    }
    private RectF rectOf(JSONObject r) {
        if (r == null) return null;
        double x = r.optDouble("x", Double.NaN), y = r.optDouble("y", Double.NaN), w = r.optDouble("w", Double.NaN), hh = r.optDouble("h", Double.NaN);
        if (Double.isNaN(x) || Double.isNaN(y) || Double.isNaN(w) || Double.isNaN(hh) || w <= 0 || hh <= 0) return null;
        // 网页的 CSS 像素 → 盖层像素：WebView 在内容区左上角铺满，盖层与它同位置
        return new RectF((float) x * d, (float) y * d, (float) (x + w) * d, (float) (y + hh) * d);
    }
    private static float aspectOf(Item m) { return m.w > 0 && m.h > 0 ? m.w / (float) m.h : 16 / 9f; }
    /**
     * 网页没给宽高（聊天里用户发的视频、没探过的文件）时 aspectOf 只能先猜 16:9，竖屏录像就会先被压成横条。
     * 静帧（网页交来的当前帧 / 服务端海报）和视频同比例，先按它定；解码器报出真实尺寸后以那个为准（res 非空）。
     */
    private void stillAspect(Bitmap b) {
        if (b == null || cur == null || view == null || (cur.w > 0 && cur.h > 0) || !res.isEmpty()) return;
        if (b.getWidth() > 0 && b.getHeight() > 0) view.setAspect(b.getWidth() / (float) b.getHeight());
    }

    private static Bitmap decodeDataUrl(String s) {
        if (s == null || !s.startsWith("data:image")) return null;
        int c = s.indexOf(',');
        if (c < 0) return null;
        try { byte[] b = Base64.decode(s.substring(c + 1), Base64.DEFAULT); return BitmapFactory.decodeByteArray(b, 0, b.length); } catch (Exception e) { return null; }
    }

    interface BmpCb { void done(Bitmap b); }
    /** 海报：http(s) 地址自己拉；本地文件按 t 抽一帧 */
    private void loadPoster(Item m, BmpCb cb) {
        if (m.posterBmp != null) { cb.done(m.posterBmp); return; }
        final String url = m.poster, local = m.local;
        try {
            io.execute(() -> {
                Bitmap b = null;
                try {
                    if (url != null && url.startsWith("http")) b = fetchBitmap(url);
                    else if (local != null) {
                        Uri u = host.localUri(local);
                        if (u != null) {
                            MediaMetadataRetriever r = new MediaMetadataRetriever();
                            try { r.setDataSource(act, u); b = r.getFrameAtTime(0); } finally { try { r.release(); } catch (Exception ignored) {} }
                        }
                    }
                } catch (Exception ignored) {}
                final Bitmap fb = b;
                h.post(() -> { if (fb != null) m.posterBmp = fb; cb.done(fb); if (fb != null && m == cur) updateSession(true); });
            });
        } catch (Exception e) { cb.done(null); }
    }
    private Bitmap fetchBitmap(String url) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(5000); c.setReadTimeout(8000);
        for (Map.Entry<String, String> e : headers.entrySet()) c.setRequestProperty(e.getKey(), e.getValue());
        try (InputStream in = c.getInputStream()) { return BitmapFactory.decodeStream(in); }
        finally { c.disconnect(); }
    }

    /** 转码流的探测：时长（没给时）与动态范围（流畅档时也要报原片是什么） */
    private void probe(Item m) {
        final String url = m.probe;
        try {
            io.execute(() -> {
                try {
                    HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
                    c.setConnectTimeout(5000); c.setReadTimeout(8000);
                    for (Map.Entry<String, String> e : headers.entrySet()) c.setRequestProperty(e.getKey(), e.getValue());
                    String body;
                    try (InputStream in = c.getInputStream()) {
                        ByteArrayOutputStream bo = new ByteArrayOutputStream(); byte[] buf = new byte[4096]; int n;
                        while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
                        body = bo.toString("UTF-8");
                    } finally { c.disconnect(); }
                    JSONObject o = new JSONObject(body);
                    final double du = o.optDouble("duration", 0);
                    h.post(() -> { if (m == cur && du > 0) { probeDur = du; if (view != null) view.refreshTime(); } });
                } catch (Exception ignored) {}
            });
        } catch (Exception ignored) {}
    }

    interface FrameCb { void done(Bitmap b); }
    /** 拷下当前画面（PixelCopy，长边不超过 1280）；拷不到就用静帧 / 海报 */
    private void capture(FrameCb cb) {
        android.view.SurfaceView sv = view.surface;
        int w = sv.getWidth(), hh = sv.getHeight();
        if (!firstFrame || w <= 0 || hh <= 0 || !sv.getHolder().getSurface().isValid()) { cb.done(cur != null ? cur.posterBmp : null); return; }
        float k = Math.min(1f, 1280f / Math.max(w, hh));
        Bitmap b = Bitmap.createBitmap(Math.max(1, Math.round(w * k)), Math.max(1, Math.round(hh * k)), Bitmap.Config.ARGB_8888);
        try {
            PixelCopy.request(sv, b, res -> cb.done(res == PixelCopy.SUCCESS ? b : (cur != null ? cur.posterBmp : null)), h);
        } catch (Exception e) { cb.done(cur != null ? cur.posterBmp : null); }
    }
    private static String jpeg(Bitmap b) {
        try {
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            b.compress(Bitmap.CompressFormat.JPEG, 85, bo);
            return "data:image/jpeg;base64," + Base64.encodeToString(bo.toByteArray(), Base64.NO_WRAP);
        } catch (Exception e) { return null; }
    }
}
