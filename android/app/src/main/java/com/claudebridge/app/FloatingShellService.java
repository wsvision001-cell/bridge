package com.claudebridge.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.graphics.PixelFormat;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.DisplayMetrics;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.KeyEvent;
import android.view.WindowManager;
import android.text.InputType;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.LinearLayout;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * 「悬浮外壳」前台服务：手机被操作时浮在所有 app 之上的那一层（灯带、操作反馈、话卡），见 ShellView。
 *
 * 【双窗口】
 *   · 画层 = 全屏 + FLAG_NOT_TOUCHABLE 的悬浮窗，托管 ShellView。永不改尺寸、全屏穿透，不挡下面的 app。
 *   · 触层 = 一个不画任何东西的小窗，大小位置跟着话卡走（ShellView 回调），把手势转给 ShellView.handleTouch。
 *     它不画东西，所以改尺寸没有可见的抖动；它还带 WATCH_OUTSIDE_TOUCH，屏幕别处有触摸落下时能知道（用来认出用户自己碰了屏幕）。
 *   · 输入条 = 第三个小窗（能拿焦点、收键盘），只在用户要打字时摆到话卡里留出的位置上。
 *
 * 外壳事件从两处来：PhoneControlService / 无障碍服务（PC 上的会话在操作这台手机），
 * 和本服务里的 ClaudeStream（用户把 Claude 挂在这台手机上、直接从外壳下指令）。
 */
public class FloatingShellService extends Service {
    static final String CH = "bridge_float_shell";
    static final int ID = 7102;
    static final String ACTION_STOP = "stop";
    public static volatile boolean RUNNING = false;

    // —— E2 协调器入口（§12.2b）：同进程内 PhoneControlService 静态直调，转主线程驱动 drawView ——
    private static volatile FloatingShellService sInstance;
    private static final Handler sMain = new Handler(Looper.getMainLooper());

    private WindowManager wm;
    private ShellView drawView;
    private View touchView;
    private WindowManager.LayoutParams drawLp, touchLp;
    private boolean touchViaAcc = false;   // 触层是否借无障碍服务挂成 TYPE_ACCESSIBILITY_OVERLAY
    // 画层也借无障碍服务挂：普通悬浮窗只要不拦触摸，系统就不许它超过八成不透明（防遮挡点击），话卡会透出底下的字；
    // 无障碍的窗口是受信任的，没有这个上限，系统设置这类会隐藏第三方悬浮窗的页面上也照常显示。
    private boolean drawViaAcc = false;

    // —— 挂载的 Claude：原生输入条 + 原生 SSE 传输（ClaudeStream）。无 WebView。——
    private android.view.View inputView;        // 原生输入条：一个看不见的 EditText 小窗，摆在话卡的输入位上，只负责拿焦点、收键盘
    private boolean replyMode = false;          // 这次打字是「在话卡里回一句」（发回 PC 上那个会话），不是给挂载的 Claude 下指令
    private volatile String sayOwner = "", sayAgent = "";   // 最近说话的是哪个会话：回复发回它、月桥键打开它
    private EditText inputEdit;
    private WindowManager.LayoutParams inputLp;
    private boolean inputShown = false;
    private ClaudeStream stream;                // 原生 Claude 对话流（POST /api/chat 的 SSE，纯 Java 解析事件）
    private int winOffX = 0, winOffY = 0;    // 画层窗口原点相对屏幕的偏移：个别 ROM 不让悬浮窗伸进挖孔区时非 0，触层定位要补偿
    // —— 挂载的会话：拖菊花挂载时存，submitInput 随每轮带给 ClaudeStream ——
    private String mountKind, mountSessionId, mountModel, mountEffort;
    // 挂载真热身（维护者选「挂载时真跑一遍热身」）：发一条预热消息让模型进入操控角色 + 建好会话(sessionId 回填)，
    // 下拉对话 continue 续连；全程静默(保持思考动画、不弹输出态)。onDone/onError/超时 → 待命 + 震 B。
    private volatile boolean preheating = false;
    private final Runnable preheatTimeout = this::preheatDone;   // 热身卡住(网络)兜底：别永远停在思考态
    private static final String PREHEAT_PROMPT =
        "[系统·挂载预热] 你刚被挂载到用户这台安卓手机的悬浮外壳上待命。用户接下来会点屏幕顶上那一小段短线给你下指令，"
      + "多半是让你【操控这台手机】帮他做事（你有 mcp__phoneControl__* 那组工具、以及本机已沉淀的各 app 操作经验）。"
      + "现在请【只用一句话】确认你已就绪即可——【不要调用任何工具、不要做任何操作】。"
      + "记住之后的风格：回复尽量简短（你的话显示在手机屏幕上的一张小卡里，最多四行），操作类需求先 phone_screen 看当前屏幕再动手，能用经验就别重复试探。";
    private final ClaudeStream.Listener preheatCb = new ClaudeStream.Listener() {
        @Override public void onText(String t) {}        // 静默：热身全程不弹输出态、保持思考动画
        @Override public void onThinking() {}
        @Override public void onToolUse() {}
        @Override public void onDone(String t) { sMain.post(FloatingShellService.this::preheatDone); }
        @Override public void onError(String m) { sMain.post(FloatingShellService.this::preheatDone); }
    };

    @Override public IBinder onBind(Intent i) { return null; }

    @Override public void onCreate() {
        super.onCreate();
        sInstance = this;
        PhoneControlService.installCrashReporter(this);
        PerfWatch.ensure(this);
        ensureChannel(this);
    }

    // ———————————————————————— 外壳事件入口（各线程都能调，内部转主线程）————————————————————————
    private interface Use { void run(ShellView v, FloatingShellService s); }
    private static void ui(final Use u) {
        final FloatingShellService s = sInstance;
        if (s == null) return;
        sMain.post(() -> { if (s.drawView != null) u.run(s.drawView, s); });
    }
    /** 在主线程做完再回来（最多等 waitMs）：动手之前必须先生效的那几样用它。 */
    private static void uiSync(final Use u, long waitMs) {
        final FloatingShellService s = sInstance;
        if (s == null) return;
        if (Looper.myLooper() == Looper.getMainLooper()) { if (s.drawView != null) u.run(s.drawView, s); return; }
        final java.util.concurrent.CountDownLatch latch = new java.util.concurrent.CountDownLatch(1);
        sMain.post(() -> { try { if (s.drawView != null) u.run(s.drawView, s); } finally { latch.countDown(); } });
        try { latch.await(waitMs, java.util.concurrent.TimeUnit.MILLISECONDS); } catch (InterruptedException ignored) {}
    }
    private static volatile boolean sTaken = false;
    /** 有会话开始操作这台手机（agent = claude / codex / agy / connector）。 */
    static void takeover(final String agent, String label) { sTaken = true; ui((v, s) -> v.takeover(markOf(agent))); }
    /** 会话交还手机。 */
    static void release() { sTaken = false; ui((v, s) -> v.release()); }
    static boolean takenOver() { return RUNNING && sTaken; }
    private static String markOf(String agent) { return agent == null || agent.isEmpty() || "connector".equals(agent) ? "claude" : agent; }
    /** PC 上那个会话的模型说了一段话。挂载的 Claude 正在说话时不收（那条路自己会把话送上来，收了就重复）。 */
    static void say(final String agent, String label, final String owner, final String text, final boolean fin, final String state) {
        if (streamActive) return;
        if (fin) sTaken = false;
        ui((v, s) -> {
            s.sayOwner = owner == null ? "" : owner; s.sayAgent = agent == null ? "" : agent;
            if (fin) s.hideInputInternal();
            v.say(markOf(agent), text, fin, state, false);
        });
    }
    /** 这一步要碰的区域：话卡先让开。返回动手前要等的毫秒数。 */
    static int fxPrepare(final android.graphics.Rect zone) {
        final int[] hold = { 0 };
        uiSync((v, s) -> hold[0] = v.prepare(zone), 300);
        return hold[0];
    }
    static void fxDone() { ui((v, s) -> v.actionDone()); }
    static void fxTap(final float x, final float y, final android.graphics.Rect box, final boolean longPress, final int durMs) { ui((v, s) -> v.fxTap(x, y, box, longPress, durMs)); }
    static void fxSwipe(final float x1, final float y1, final float x2, final float y2, final int durMs, final int holdMs) { ui((v, s) -> v.fxSwipe(x1, y1, x2, y2, durMs, holdMs)); }
    static void fxPinch(final float cx, final float cy, final float scale, final int durMs) { ui((v, s) -> v.fxPinch(cx, cy, scale, durMs)); }
    static void fxType(final android.graphics.Rect field) { ui((v, s) -> v.fxType(field)); }
    static void fxTarget(final android.graphics.Rect box) { ui((v, s) -> v.fxTarget(box)); }
    static void fxKey(final String glyph, final String label) { ui((v, s) -> v.fxKey(glyph, label)); }
    /**
     * 高危动作要用户确认。cb.onChoice(1) = 允许，0 = 拒绝。壳不在 → 立即回 0，PC 端回退到聊天里问。
     * focus：这次确认涉及画面上的哪几块（屏幕像素），卡不压着它们。
     */
    static void askConfirm(final String agent, final String title, final String q, final String detail, final String yes, final String no,
                           final java.util.List<android.graphics.Rect> focus, final ShellView.ChoiceCb cb) {
        final FloatingShellService s0 = sInstance;
        if (s0 == null) { if (cb != null) cb.onChoice(0); return; }
        ui((v, s) -> {
            s.hideInputInternal();
            v.ask(markOf(agent), title == null || title.isEmpty() ? L.t(s, "待确认", "Needs approval") : title, q, detail,
                    new String[] { no, yes }, focus, cb);
        });
    }
    /** 按应用授权：这个会话第一次要操作某个 app。cb：0 = 拒绝，1 = 本会话允许，2 = 始终允许（敏感 app 不给这一项）。 */
    static void askApp(final String agent, final String label, final boolean sensitive, final ShellView.ChoiceCb cb) {
        final FloatingShellService s0 = sInstance;
        if (s0 == null) { if (cb != null) cb.onChoice(0); return; }
        ui((v, s) -> {
            s.hideInputInternal();
            String who = ShellView.agentName(markOf(agent));
            String q = L.t(s, who + " 请求操作「" + label + "」，是否允许？", who + " wants to use “" + label + "”. Allow it?");
            String deny = L.t(s, "拒绝", "Deny"), once = L.t(s, "本会话允许", "This session"), always = L.t(s, "始终允许", "Always");
            // 主键放最后：只这一次的「本会话允许」是主键，「始终允许」排在它前面
            final String[] b = sensitive ? new String[] { deny, once } : new String[] { deny, always, once };
            v.ask(markOf(agent), L.t(s, "待批准", "Awaiting approval"), q, "", b, null,
                    which -> { if (cb != null) cb.onChoice(which <= 0 ? 0 : (!sensitive && which == 1) ? 2 : 1); });
        });
    }
    /**
     * 无障碍服务刚连上或断开：两层窗口挂在谁名下要跟着换（借它挂的窗口会随它一起没掉；它刚连上时则该换成受信任的那种）。
     * 重挂会丢掉话卡当前的样子，只把「挂载着 Claude」这件事带过去。
     */
    static void onA11yChanged() {
        final FloatingShellService s = sInstance;
        if (s == null) return;
        sMain.post(() -> {
            if (!RUNNING || s.wm == null) return;
            boolean armed = s.drawView != null && s.drawView.isArmed();
            s.detachViews();
            s.addOverlay();
            if (armed && s.drawView != null) s.drawView.setArmed(true);
        });
    }
    /** 撤下确认 / 授权卡（超时没人点）。 */
    static void dismissAsk() { ui((v, s) -> v.dismissAsk()); }
    /** 用户叫停了（音量键）。 */
    static void halted() { sTaken = false; ui((v, s) -> { s.hideInputInternal(); v.halted(); }); }
    /**
     * 截图前后：takeScreenshot 截的是合成屏，会带上外壳，所以这一下外壳整个不画。
     * 要等这一帧真的合成出去才能截，所以 begin 会在调用线程上停一小会儿。
     */
    static void captureBegin() {
        if (sInstance == null) return;
        uiSync((v, s) -> v.setCapturing(true), 200);
        try { Thread.sleep(70); } catch (InterruptedException ignored) {}
    }
    static void captureEnd() { ui((v, s) -> v.setCapturing(false)); }
    /** 我们自己发手势的那一段，触层收成 1×1：注入的手势和真手指一样，会落到最上面的可触摸窗口上。 */
    static void gestureGuard(final boolean on) {
        if (sInstance == null) return;
        if (on) uiSync((v, s) -> v.setGuard(true), 120); else ui((v, s) -> v.setGuard(false));
    }
    /** 键盘的位置（没有键盘传 null）和正在输入的框。 */
    static void onIme(final android.graphics.Rect ime, final android.graphics.Rect focus) { ui((v, s) -> v.setIme(ime, s.inputShown ? null : focus)); }
    /** 拉起输入条（待命时下指令）。 */
    static void showInput() { ui((v, s) -> s.openAsk(false)); }
    /** 收起输入条。 */
    static void hideInput() { ui((v, s) -> s.hideInputInternal()); }

    // —— 把 Claude 挂在这台手机上：前端拖菊花进判定区松手 → NativeStore.mountClaude → 这里 ——
    /** 挂载：记住会话配置 + 经验库预热（§2.4 轻量挂载，不起 query）→ 预热态(思考动画) → 待命(辉光亮 + 震 B)。 */
    static void mountClaude(String kind, String sessionId, String model, String effort) {
        final FloatingShellService s = sInstance;
        if (s == null) return;
        sMain.post(() -> {
            if (s.drawView == null) return;
            s.mountKind = "continue".equals(kind) ? "continue" : "new";
            s.mountSessionId = "continue".equals(kind) ? sessionId : null;   // new：首条指令后由 SDK 回填
            s.mountModel = model; s.mountEffort = effort;
            if (s.stream == null) s.stream = new ClaudeStream(s);
            s.stream.setMountConfig(s.mountSessionId, model, effort);
            // 挂载即 armed：触层立刻归位挖孔区、辉光开始渐入。【修关键 bug】此前 armed 在预热完才置 true，
            // 预热态 touchRegion 命中「!armed → {0,0,1,1}」把触层甩到屏幕左上角，挖孔区收不到触摸 →
            // 预热态手势全错乱（下拉碰空、触层归位瞬间坐标跳变被连点判定误吃成 tap 累加触发卸载）。
            s.drawView.setArmed(true);
            new Thread(() -> {
                s.postPreheat();                     // 暖经验缓存进内存（零输出）
                // 真热身：发一条预热消息让模型进入操控角色 + 建好会话(sessionId 回填)，下拉对话续连。
                // 全程静默(思考动画持续、不弹输出态)；onDone/onError/超时 → 待命 + 震 B。
                sMain.post(() -> {
                    if (s.drawView == null || s.stream == null) return;
                    s.preheating = true;
                    s.stream.send(PREHEAT_PROMPT, s.preheatCb);
                    sMain.postDelayed(s.preheatTimeout, 20000);   // 热身卡住兜底：到点没回也进待命
                });
            }).start();
        });
    }
    /** 卸载（连点5 / 前端主动）：断流 + 清会话 + 辉光渐暗消失 + 震 C。 */
    static void unmount() {
        final FloatingShellService s = sInstance;
        if (s == null) return;
        sMain.post(s::unmountInternal);
    }
    /** 拖菊花进/出判定区：结变大一点（示意放这里）+ 进区震 A。 */
    static void capsuleDropHint(boolean inZone) {
        final FloatingShellService s = sInstance;
        if (s == null) return;
        sMain.post(() -> {
            if (s.drawView == null) return;
            s.drawView.setDropHint(inZone);
            if (inZone) s.vibrateTick();   // 震 A：进区吸附
        });
    }
    /** 热身完成(onDone/onError/超时) → 待命 + 震 B 就绪。防 onDone 与超时重复触发。 */
    private void preheatDone() {
        if (!preheating) return;
        preheating = false;
        sMain.removeCallbacks(preheatTimeout);
        if (drawView != null) vibrateReady();
    }
    private void unmountInternal() {
        try { if (stream != null) { stream.cancel(); stream.clearSession(); } } catch (Exception ignored) {}
        preheating = false; sMain.removeCallbacks(preheatTimeout);   // 卸载也收掉热身态
        streamActive = false;
        mountKind = null; mountSessionId = null;
        hideInputInternal();
        if (drawView != null) { drawView.release(); drawView.setArmed(false); }
        vibrateUnmount();   // 震 C：丝滑渐弱
    }
    /** 停止键：挂载的 Claude 正在跑 → 断本地流 + 让后端停；否则是 PC 上的会话在操作 → 和音量键叫停同一条路。 */
    private void stopPressed() {
        if (streamActive && stream != null) {
            try { stream.cancel(); stream.stopRemote(); } catch (Exception ignored) {}
            streamActive = false; sTaken = false;
            if (drawView != null) drawView.halted();
            vibrateTick();
        } else PhoneControlService.hardStop(this);
    }
    // —— 三种震动（§4，手感必须区分）：A/B 清脆短促(EFFECT_CLICK/HEAVY_CLICK)、C 丝滑渐弱(waveform 渐弱包络) ——
    private android.os.Vibrator vibrator() { return (android.os.Vibrator) getSystemService(VIBRATOR_SERVICE); }
    private void vibrateTick() {   // 手感 A：进判定区，清脆"咔哒"
        try {
            android.os.Vibrator v = vibrator(); if (v == null) return;
            if (Build.VERSION.SDK_INT >= 29) v.vibrate(android.os.VibrationEffect.createPredefined(android.os.VibrationEffect.EFFECT_CLICK));
            else if (Build.VERSION.SDK_INT >= 26) v.vibrate(android.os.VibrationEffect.createOneShot(18, android.os.VibrationEffect.DEFAULT_AMPLITUDE));
            else v.vibrate(18);
        } catch (Exception ignored) {}
    }
    private void vibrateReady() {   // 手感 B：预热就绪，略强确认（与 A 同族）
        try {
            android.os.Vibrator v = vibrator(); if (v == null) return;
            if (Build.VERSION.SDK_INT >= 29) v.vibrate(android.os.VibrationEffect.createPredefined(android.os.VibrationEffect.EFFECT_HEAVY_CLICK));
            else if (Build.VERSION.SDK_INT >= 26) v.vibrate(android.os.VibrationEffect.createOneShot(28, 255));
            else v.vibrate(28);
        } catch (Exception ignored) {}
    }
    private void vibrateUnmount() {   // 手感 C：卸载，丝滑柔和、稍长、渐弱（与 A/B 明显不同）
        try {
            android.os.Vibrator v = vibrator(); if (v == null) return;
            if (Build.VERSION.SDK_INT >= 26)
                v.vibrate(android.os.VibrationEffect.createWaveform(new long[]{0, 45, 25, 35, 25, 25}, new int[]{0, 130, 0, 80, 0, 40}, -1));
            else v.vibrate(new long[]{0, 45, 25, 35, 25, 25}, -1);
        } catch (Exception ignored) {}
    }
    // 经验库预热（§5.3）：POST /api/phone-control/preheat，把经验读进 PC 内存。不发对话、零输出。
    private void postPreheat() {
        SharedPreferences sp = getSharedPreferences("bridge", MODE_PRIVATE);
        String base0 = sp.getString("bridge-server", "");
        String token = sp.getString("bridge-token", null);
        if (base0 == null || base0.isEmpty()) return;
        String base = base0.replaceAll("/+$", "");
        try {
            HttpURLConnection c = (HttpURLConnection) new URL(base + "/api/phone-control/preheat").openConnection();
            c.setRequestMethod("POST");
            if (token != null && !token.isEmpty()) c.setRequestProperty("Authorization", "Bearer " + token);
            c.setRequestProperty("X-Bridge-Device", DeviceIdentity.id(this));
            c.setRequestProperty("Content-Type", "application/json");
            c.setConnectTimeout(8000); c.setReadTimeout(8000); c.setDoOutput(true);
            OutputStream os = c.getOutputStream(); os.write("{}".getBytes("UTF-8")); os.close();
            c.getResponseCode(); c.disconnect();
        } catch (Exception ignored) {}
    }
    // —— 挂载的 Claude 的话（ClaudeStream 回调）——
    static volatile boolean streamActive = false;   // 挂载的 Claude 这一轮正在跑：它的话由 ClaudeStream 送上来，PC 那边推来的同一句不收
    /** 流式正文（同一句话越来越长地送来）；done = 这一轮说完了。 */
    static void onReply(final String text, final boolean done) {
        if (done) { streamActive = false; sTaken = false; }
        ui((v, s) -> { s.sayOwner = ""; s.sayAgent = "claude"; v.say("claude", text, done, "", true); });
    }
    static void onAgentError(final String msg) {
        streamActive = false; sTaken = false;
        ui((v, s) -> v.say("claude", msg, true, "err", false));
    }

    static void ensureChannel(Context ctx) { ensureChannel(ctx, false); }
    /** relabel=true：界面语言切换后只给【已存在】的通道换名称/说明（沿用其当前重要性，系统不会改用户的通知设置）。 */
    static void ensureChannel(Context ctx, boolean relabel) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) ctx.getSystemService(NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel old = nm.getNotificationChannel(CH);
        if ((old != null) != relabel) return;
        NotificationChannel c = new NotificationChannel(CH, L.t(ctx, "悬浮外壳", "Floating shell"),
                old != null ? old.getImportance() : NotificationManager.IMPORTANCE_LOW);
        c.setDescription(L.t(ctx, "悬浮外壳开启期间常驻显示，点击「停止」可关闭。",
                "Shown while the floating shell is on. Tap “Stop” to turn it off."));
        c.setShowBadge(false);
        nm.createNotificationChannel(c);
    }

    /** 界面语言切换：常驻通知按新语言重发（同 id 替换，不新增）。 */
    static void refreshNotification(Context ctx) {
        if (!RUNNING) return;
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(ID, buildOngoing(ctx));
        } catch (Exception ignored) {}
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) { stopShell(); return START_NOT_STICKY; }

        Notification n = buildOngoing(this);
        try {
            // specialUse：悬浮外壳不做数据同步，且 dataSync 的 6h/24h 上限会让它开半天就消失。
            if (Build.VERSION.SDK_INT >= 34) startForeground(ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            else startForeground(ID, n);
        } catch (Exception e) { stopSelf(); return START_NOT_STICKY; }

        if (Build.VERSION.SDK_INT >= 23 && !Settings.canDrawOverlays(this)) { stopShell(); return START_NOT_STICKY; }

        if (drawView == null) addOverlay();
        RUNNING = true;
        getSharedPreferences("bridge", MODE_PRIVATE).edit().putBoolean("floatShellOn", true).apply();
        return START_STICKY;
    }

    /** 系统判前台服务超时（A14+ 配额；specialUse 正常不触发，兜底防
        ForegroundServiceDidNotStopInTimeException 崩溃）。必须自行停服。 */
    @Override public void onTimeout(int startId) { stopShell(); }

    private void addOverlay() {
        wm = (WindowManager) getSystemService(WINDOW_SERVICE);
        int type = Build.VERSION.SDK_INT >= 26
                ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                : WindowManager.LayoutParams.TYPE_PHONE;

        // —— 画层：全屏、NOT_TOUCHABLE、永不 resize —— 画面不会因窗口重排抽一下，且全屏穿透不挡下面 app。
        drawView = new ShellView(this, shellHost);
        drawLp = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT, type,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
                        | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                        | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS
                        // Service 挂的窗默认【不开】硬件加速 → 全屏半透明软件层在部分机型合成发灰/透；
                        // 开 GPU 合成让纯黑就是纯黑（BlurMaskFilter 辉光在 API28+ 硬件层照常）。
                        | WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
                PixelFormat.TRANSLUCENT);
        drawLp.gravity = Gravity.TOP | Gravity.START;
        drawLp.x = 0; drawLp.y = 0;
        if (Build.VERSION.SDK_INT >= 28)
            drawLp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS;

        // 【挖孔活水】画层自身的 window insets 就带 DisplayCutout——本窗坐标系、当前旋转/分辨率下的实时值，
        // 且旋转/三星切分辨率时系统会重派发。有它就不依赖 MainActivity 缓存的 SP（缓存会因横屏采集、
        // FHD+↔QHD+ 切换、或从未打开过 app 而错/缺——S26 Ultra「没找准挖孔」的主要来源）。
        // applyCutout()（缓存/兜底）仍先跑一遍垫底，本回调到货后覆盖为 live。
        if (Build.VERSION.SDK_INT >= 28) {
            drawView.setOnApplyWindowInsetsListener((v, insets) -> {
                try {
                    android.view.DisplayCutout dc = insets.getDisplayCutout();
                    if (dc != null && dc.getBoundingRects() != null && !dc.getBoundingRects().isEmpty()) {
                        android.graphics.Rect rc = dc.getBoundingRects().get(0);
                        for (android.graphics.Rect r : dc.getBoundingRects()) if (r.top < rc.top) rc = r;
                        final android.graphics.Rect fr = new android.graphics.Rect(rc);
                        v.post(() -> applyLiveCutout(fr));   // 布局完成后再取窗口原点偏移（此刻 getLocationOnScreen 还没准）
                    }
                } catch (Exception ignored) {}
                return insets;
            });
        }

        // —— 触层：小、隐形、可接触摸；按状态 resize（隐形 → 无视觉抖动），把手势转发给画层 ——
        // #166：无障碍开着 → 借它挂 TYPE_ACCESSIBILITY_OVERLAY（层级更高、可能收到挖孔/状态栏内触摸），
        //   触发区精准卡挖孔一圈；无障碍不可用 / 挂失败 → 退普通 overlay（挖孔下方，原行为）。
        BridgeAccessibilityService acc = BridgeAccessibilityService.instance;
        drawViaAcc = acc != null;
        if (drawViaAcc) drawLp.type = WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY;
        touchViaAcc = acc != null;
        int touchType = touchViaAcc ? WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY : type;
        touchView = new View(this);
        touchLp = new WindowManager.LayoutParams(
                10, 10, touchType,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                        | WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH
                        | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                        | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                PixelFormat.TRANSLUCENT);
        touchLp.gravity = Gravity.TOP | Gravity.START;
        touchLp.x = 0; touchLp.y = 0;
        if (Build.VERSION.SDK_INT >= 28)
            touchLp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS;
        // handleTouch 用【画层视图坐标】做几何判定 → 把触层屏幕坐标减回窗口原点偏移（winOff 非 0 仅见于
        // 不让悬浮窗伸进挖孔区的 ROM，正常机型恒 0、行为不变）。
        touchView.setOnTouchListener((v, ev) -> drawView != null && drawView.handleTouch(ev, touchLp.x - winOffX, touchLp.y - winOffY));

        try {
            boolean drawOk = false;
            if (drawViaAcc && acc != null) drawOk = acc.addOverlayView(drawView, drawLp);
            if (!drawOk) { drawViaAcc = false; drawLp.type = type; wm.addView(drawView, drawLp); }
            boolean touchOk = false;
            if (touchViaAcc && acc != null) touchOk = acc.addOverlayView(touchView, touchLp);
            if (!touchOk) {   // 无障碍不可用 / 挂失败 → 退普通 overlay
                touchViaAcc = false;
                touchLp.type = type;
                wm.addView(touchView, touchLp);
            }
        } catch (Exception e) { stopShell(); return; }
        applyCutout();   // → drawView.setCutout → 触层定位
    }

    // ShellView 回来找宿主的几件事：触层该多大、用户点了什么、输入条摆哪。都在主线程。
    private final ShellView.Host shellHost = new ShellView.Host() {
        // 回调给的是画层视图坐标；触层窗口定位用屏幕坐标 → 加上画层窗口原点偏移
        @Override public void onTouchRegion(int x, int y, int w, int h) {
            if (touchLp == null || touchView == null) return;
            touchLp.x = x + winOffX; touchLp.y = y + winOffY; touchLp.width = Math.max(1, w); touchLp.height = Math.max(1, h);
            BridgeAccessibilityService a = BridgeAccessibilityService.instance;
            if (touchViaAcc && a != null) a.updateOverlayView(touchView, touchLp);
            else if (wm != null) { try { wm.updateViewLayout(touchView, touchLp); } catch (Exception ignored) {} }
        }
        @Override public void onStop() { stopPressed(); }
        @Override public void onAsk(boolean reply) { openAsk(reply); }
        @Override public void onInputBox(int x, int y, int w, int h, boolean show) { placeInput(x, y, w, h, show); }
        @Override public void onSend() { submitInput(); }
        @Override public void onOpenSession() { openSessionInApp(); }
        @Override public void onUnmount() { unmountInternal(); }
        @Override public void onOutsideTouch() {
            BridgeAccessibilityService a = BridgeAccessibilityService.instance;
            if (a != null) a.noteOutsideTouch();
        }
    };
    /** 月桥键：回到 bridge 里的这个会话（没有会话可指就只打开 app）。 */
    private void openSessionInApp() {
        try {
            Intent it = new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
            if (!sayOwner.isEmpty()) { it.putExtra(MsgNotify.EXTRA_SESSION, sayOwner); it.setAction("bridge.open." + sayOwner); }
            startActivity(it);
        } catch (Exception ignored) {}
    }

    /** 三星 One UI 等把圆孔报成「竖条」(h>w)：直径=宽、圆底对齐、圆顶=底−直径−0.75px 补偿；
        否则已是紧外接，原样用。返回 {D, cx, top}。 */
    private float[] restoreCircle(float x, float y, float w, float h, float density) {
        if (h > w + density) return new float[] { w, x + w / 2f, y + h - w - 0.75f * density };
        return new float[] { w, x + w / 2f, y };
    }

    /** 落几何：外壳按它摆待命的结（摄像头孔正下方）。 */
    private void setCut(float D, float cx, float top) {
        if (drawView != null) drawView.setCutout(D, cx, top);
    }

    /** 活水到货：画层自身 insets 的挖孔矩形（已是本窗坐标系、当前分辨率实时值）→ 还原真圆覆盖缓存。
        顺带取窗口原点相对屏幕的偏移（个别 ROM 不让悬浮窗伸进挖孔区时非 0），给触层定位补偿。 */
    private void applyLiveCutout(android.graphics.Rect rc) {
        if (drawView == null) return;
        int[] loc = new int[2];
        try { drawView.getLocationOnScreen(loc); } catch (Exception ignored) { loc[0] = 0; loc[1] = 0; }
        winOffX = loc[0]; winOffY = loc[1];
        float density = getResources().getDisplayMetrics().density;
        float[] g = restoreCircle(rc.left, rc.top, rc.width(), rc.height(), density);
        setCut(g[0], g[1], g[2]);
    }

    /** 垫底：读 MainActivity 在 inset 回调里存的挖孔缓存（raw px）。校验采集时窗口尺寸——
        横竖屏与当前不符判废（横屏采集的坐标画出来整体错位）、宽度不同按比例换算（三星「屏幕分辨率」
        FHD+↔QHD+ 切换）。缓存不可用退「状态栏下 22dp 居中」估算，等 live insets 到货覆盖。 */
    private void applyCutout() {
        SharedPreferences sp = getSharedPreferences("bridge", MODE_PRIVATE);
        DisplayMetrics dm = getResources().getDisplayMetrics();
        float density = dm.density;
        int bx = sp.getInt("cutout_px_x", -1), by = sp.getInt("cutout_px_y", -1),
            bw = sp.getInt("cutout_px_w", -1), bh = sp.getInt("cutout_px_h", -1),
            sw = sp.getInt("cutout_px_sw", -1), sh = sp.getInt("cutout_px_sh", -1);
        boolean ok = bw > 0;
        float scale = 1f;
        if (ok && sw > 0 && sh > 0) {
            if ((sh > sw) != (dm.heightPixels > dm.widthPixels)) ok = false;
            else if (sw != dm.widthPixels) scale = dm.widthPixels / (float) sw;
        }
        if (ok) {
            float[] g = restoreCircle(bx * scale, by * scale, bw * scale, bh * scale, density);
            setCut(g[0], g[1], g[2]);
        } else {
            int sb = 0;
            int resId = getResources().getIdentifier("status_bar_height", "dimen", "android");
            if (resId > 0) sb = getResources().getDimensionPixelSize(resId);
            setCut(22 * density, dm.widthPixels / 2f, sb + 6 * density);
        }
    }

    // ============================ 输入条：话卡里留出一格，真正收键盘的是叠在上面的这个小窗 ============================
    /** reply=true：在话卡里回一句（发回 PC 上那个会话）；false：待命时给挂载的 Claude 下指令。 */
    private void openAsk(boolean reply) {
        if (wm == null || drawView == null) return;
        if (!reply && !drawView.isArmed()) return;
        replyMode = reply;
        ensureInput();
        if (inputView == null) return;
        String hint = reply ? L.t(this, "回复", "Reply") : L.t(this, "交给 Claude", "Ask Claude");
        inputEdit.setText("");
        inputShown = true;
        drawView.openInput(reply, hint);   // → onInputBox → placeInput 把小窗摆上去
    }
    private void placeInput(int x, int y, int w, int h, boolean show) {
        if (inputView == null || inputLp == null || wm == null) return;
        if (!show || !inputShown) { if (inputView.getVisibility() != View.GONE) inputView.setVisibility(View.GONE); return; }
        inputLp.x = x + winOffX; inputLp.y = y + winOffY; inputLp.width = Math.max(1, w); inputLp.height = Math.max(1, h);
        boolean was = inputView.getVisibility() == View.VISIBLE;
        inputView.setVisibility(View.VISIBLE);
        try { wm.updateViewLayout(inputView, inputLp); } catch (Exception ignored) {}
        if (!was) {
            inputEdit.requestFocus();
            InputMethodManager imm = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
            if (imm != null) imm.showSoftInput(inputEdit, InputMethodManager.SHOW_IMPLICIT);
        }
    }
    private void hideInputInternal() {
        if (inputView == null || !inputShown) return;
        inputShown = false;
        InputMethodManager imm = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
        if (imm != null && inputEdit != null) imm.hideSoftInputFromWindow(inputEdit.getWindowToken(), 0);
        inputView.setVisibility(View.GONE);
        if (drawView != null) drawView.closeInput();
    }
    private void submitInput() {
        if (inputEdit == null) return;
        final String text = inputEdit.getText() == null ? "" : inputEdit.getText().toString().trim();
        if (text.isEmpty()) { hideInputInternal(); return; }
        inputEdit.setText("");
        if (replyMode) {
            // 回给 PC 上那个会话：送到了卡收回成珠、等它接话；没送到把原因写在回复位上
            final String owner = sayOwner, agent = sayAgent;
            hideInputInternal();
            new Thread(() -> {
                final String err = PhoneControlService.postReply(getApplicationContext(), owner, agent, text);
                sMain.post(() -> { if (drawView != null) drawView.replyResult(err); });
            }).start();
            return;
        }
        if (preheating) preheatDone();   // 热身没跑完用户就发指令了：先收掉热身态（下面 send 会断热身流）
        hideInputInternal();
        streamActive = true; sTaken = true;
        if (drawView != null) drawView.takeover("claude");
        if (stream == null) stream = new ClaudeStream(this);
        stream.send(text, new ClaudeStream.Listener() {
            @Override public void onText(String full) { FloatingShellService.onReply(full, false); }
            @Override public void onThinking() {}
            @Override public void onToolUse() {}
            @Override public void onDone(String full) { FloatingShellService.onReply(full, true); }
            @Override public void onError(String msg) { FloatingShellService.onAgentError(msg); }
        });
    }

    private void ensureInput() {
        if (inputView != null) return;
        int type = Build.VERSION.SDK_INT >= 26
                ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                : WindowManager.LayoutParams.TYPE_PHONE;
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setBackgroundColor(0x00000000);
        // 点输入格【外面】就收起（NOT_TOUCH_MODAL + WATCH_OUTSIDE_TOUCH 才收得到 ACTION_OUTSIDE）
        row.setOnTouchListener((v, ev) -> {
            if (ev.getActionMasked() == MotionEvent.ACTION_OUTSIDE) { hideInputInternal(); return true; }
            return false;
        });
        inputEdit = new EditText(this);
        // 这个输入框只负责拿焦点、收键盘：它所在的小窗被不透明的话卡盖着，字和光标由话卡照着它的内容画
        inputEdit.setTextColor(0x00000000);
        inputEdit.setCursorVisible(false);
        inputEdit.addTextChangedListener(new android.text.TextWatcher() {
            @Override public void beforeTextChanged(CharSequence t, int a, int b, int c) {}
            @Override public void onTextChanged(CharSequence t, int a, int b, int c) {}
            @Override public void afterTextChanged(android.text.Editable e) { if (drawView != null) drawView.setDraft(e == null ? "" : e.toString()); }
        });
        inputEdit.setTextSize(android.util.TypedValue.COMPLEX_UNIT_DIP, 15);
        inputEdit.setBackground(null);
        inputEdit.setPadding(0, 0, 0, 0);
        inputEdit.setIncludeFontPadding(false);
        // 单行 + 键盘的回车键直接发出
        inputEdit.setSingleLine(true);
        inputEdit.setMaxLines(1);
        inputEdit.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        inputEdit.setImeOptions(EditorInfo.IME_ACTION_SEND | EditorInfo.IME_FLAG_NO_EXTRACT_UI);
        inputEdit.setOnEditorActionListener((v, actionId, ev) -> {
            if (actionId == EditorInfo.IME_ACTION_SEND
                    || (ev != null && ev.getKeyCode() == KeyEvent.KEYCODE_ENTER && ev.getAction() == KeyEvent.ACTION_DOWN)) {
                submitInput(); return true;
            }
            return false;
        });
        // 个别输入法发的是原始回车键事件
        inputEdit.setOnKeyListener((v, keyCode, ev) -> {
            if (keyCode == KeyEvent.KEYCODE_ENTER && ev.getAction() == KeyEvent.ACTION_DOWN) { submitInput(); return true; }
            if (keyCode == KeyEvent.KEYCODE_BACK && ev.getAction() == KeyEvent.ACTION_UP) { hideInputInternal(); return true; }
            return false;
        });
        row.addView(inputEdit, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        inputView = row;
        inputLp = new WindowManager.LayoutParams(
                10, 10, type,
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS | WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED
                        | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL | WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH,
                PixelFormat.TRANSLUCENT);   // 能拿焦点（不设 NOT_FOCUSABLE）才收得到键盘
        inputLp.gravity = Gravity.TOP | Gravity.START;
        inputLp.softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING
                | WindowManager.LayoutParams.SOFT_INPUT_STATE_VISIBLE;
        if (Build.VERSION.SDK_INT >= 28)
            inputLp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS;
        try { wm.addView(inputView, inputLp); inputView.setVisibility(View.GONE); }
        catch (Exception e) { inputView = null; }
    }

    // static + ctx：界面语言切换时 refreshNotification 从 Activity 侧重发同一条（PendingIntent 身份与 ctx 无关）。
    private static Notification buildOngoing(Context ctx) {
        // CLEAR_TOP：插件页压在主界面上面时光 SINGLE_TOP 不生效、会再建一个主界面（见 MainActivity.postNotif）
        Intent open = new Intent(ctx, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPi = PendingIntent.getActivity(ctx, 0, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent stop = new Intent(ctx, FloatingShellService.class).setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(ctx, 1, stop,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(ctx, CH) : new Notification.Builder(ctx);
        b.setSmallIcon(R.drawable.ic_stat_bridge)
         .setContentTitle(L.t(ctx, "悬浮外壳", "Floating shell"))
         .setOngoing(true).setOnlyAlertOnce(true)
         .setContentIntent(openPi)
         .addAction(new Notification.Action.Builder(
                 android.R.drawable.ic_menu_close_clear_cancel, L.t(ctx, "停止", "Stop"), stopPi).build());
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_LOW);
        return b.build();
    }

    private void removeViews() {
        streamActive = false; sTaken = false;
        try { if (stream != null) stream.cancel(); } catch (Exception ignored) {}
        stream = null;
        detachViews();
    }
    /** 只撤三个窗口（挂载的对话流不动）。借无障碍服务挂的窗口在它断开时已经没了，这里的移除失败属正常。 */
    private void detachViews() {
        for (View v : new View[] { inputView, touchView, drawView }) {
            if (v == null) continue;
            try { if (wm != null) wm.removeView(v); } catch (Exception ignored) {}
        }
        inputView = null; inputEdit = null; inputLp = null; inputShown = false;
        touchView = null; drawView = null; drawLp = null; touchLp = null;
    }

    private void stopShell() {
        RUNNING = false;
        try { getSharedPreferences("bridge", MODE_PRIVATE).edit().putBoolean("floatShellOn", false).apply(); } catch (Exception ignored) {}
        removeViews();
        try { stopForeground(STOP_FOREGROUND_REMOVE); } catch (Exception ignored) {}
        stopSelf();
    }

    @Override public void onDestroy() {
        RUNNING = false;
        if (sInstance == this) sInstance = null;
        removeViews();
        super.onDestroy();
    }
}
