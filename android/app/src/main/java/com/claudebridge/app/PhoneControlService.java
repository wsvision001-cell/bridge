package com.claudebridge.app;

import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.StatFs;
import android.os.SystemClock;
import android.provider.Settings;
import android.view.accessibility.AccessibilityNodeInfo;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * 「手机操控」前台服务（v2，09-25 翻修）。
 *
 * 独立于 WebView 自持一条到 PC 的长轮询命令通道：即使 bridge 退后台 / 操控时把别的 app
 * 切到前台 / Activity 被系统回收，它都在跑（WebView 退后台 JS 会冻结，所以不能走 WebView）。
 * 收到命令按 op 分发：
 *   · ping / status                          → 回通道自检 / 就绪自检（无障碍、截图、输入法、亮屏解锁…）
 *   · Tier 2 意图/系统（open_app/url/settings/share/clipboard/notify/sms/dial/call/vibrate/speak）
 *       → 服务自己用 Intent / 系统 API 执行；开 app 会等它真的到前台
 *   · 无障碍类 → 转交 BridgeAccessibilityService；动作做完在手机上等界面静下来，直接带回新画面
 * 执行完 POST /api/phone-control/result 回传。
 *
 * 【多设备】同一账号多台手机都开着操控时，PC 按设备分队列：所有请求都带 DeviceIdentity 的 id，
 * 长轮询顺带上报名字/机型/系统版本/apk 版本/就绪位，PC 据此列设备、挑设备。
 *
 * 【如实】输入回读核对、提交是否真的执行、画面动作前后有没有变，都照实回报——不再「已输入并提交」而
 * 实际没提交。熄屏/锁屏时 Tier 3 直接报错并发通知请用户解锁，不去对着锁屏乱点。
 *
 * 常驻：直到用户在设置里关或点通知里的「停止操控」。START_STICKY 让它被系统杀掉后自动重建续跑。
 */
public class PhoneControlService extends Service {
    static final String CH_CONTROL = "bridge_phone_control";   // 常驻静默（操控中）
    static final String CH_NOTIFY  = "bridge_pc_notify";       // phone_notify / 需要用户处理的提醒
    static final int ID_CONTROL = 7101;                        // 与 AgentService 的 7001/7002 错开
    static final int ID_A11Y_OFF = 7102;
    static final int ID_NEED_USER = 7103;
    static final String ACTION_STOP = "stop";
    /** 供 MainActivity.isPhoneControlRunning() 即时查询（SharedPreferences 标志做持久兜底）。 */
    public static volatile boolean RUNNING = false;
    /** 自动切到 Bridge 输入法前记下的用户原输入法 id（必须持久化：进程被杀后也要能切回去，否则用户卡在没有按键的输入法上）。 */
    private static volatile String prevImeId = null;
    private static final String SP_PREV_IME = "prevImeId";
    /** 操控静默这么久就把输入法切回去；任何一条操控指令都会顺延。 */
    private static final long IME_IDLE_MS = 30_000;

    private volatile boolean running = false;
    private Thread worker;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private android.speech.tts.TextToSpeech tts;
    private volatile boolean ttsReady = false;

    // app 中文名/别名 → 候选包名（主流全家桶 + 各厂商系统 app；按顺序取第一个已装且能启动的；
    // 内置没有的走桌面图标标签匹配兜底）。
    private static final Map<String, String[]> APP_MAP = new HashMap<>();
    static {
        String[][] m = {
            {"微信", "com.tencent.mm"}, {"wechat", "com.tencent.mm"},
            {"qq", "com.tencent.mobileqq"}, {"腾讯qq", "com.tencent.mobileqq"},
            {"支付宝", "com.eg.android.AlipayGphone"}, {"alipay", "com.eg.android.AlipayGphone"},
            {"淘宝", "com.taobao.taobao"}, {"taobao", "com.taobao.taobao"}, {"天猫", "com.tmall.wireless"},
            {"京东", "com.jingdong.app.mall"}, {"jd", "com.jingdong.app.mall"},
            {"拼多多", "com.xunmeng.pinduoduo"},
            {"高德", "com.autonavi.minimap"}, {"高德地图", "com.autonavi.minimap"}, {"amap", "com.autonavi.minimap"},
            {"百度地图", "com.baidu.BaiduMap"}, {"百度", "com.baidu.searchbox"},
            {"美团", "com.sankuai.meituan"}, {"大众点评", "com.dianping.v1"}, {"饿了么", "me.ele"},
            {"滴滴", "com.sdu.didi.psnger"}, {"滴滴出行", "com.sdu.didi.psnger"},
            {"抖音", "com.ss.android.ugc.aweme"}, {"douyin", "com.ss.android.ugc.aweme"}, {"快手", "com.smile.gifmaker"},
            {"微博", "com.sina.weibo"}, {"weibo", "com.sina.weibo"},
            {"小红书", "com.xingin.xhs"}, {"知乎", "com.zhihu.android"},
            {"哔哩哔哩", "tv.danmaku.bili"}, {"b站", "tv.danmaku.bili"}, {"bilibili", "tv.danmaku.bili"},
            {"网易云音乐", "com.netease.cloudmusic"}, {"网易云", "com.netease.cloudmusic"},
            {"qq音乐", "com.tencent.qqmusic"}, {"酷狗", "com.kugou.android"},
            {"腾讯视频", "com.tencent.qqlive"}, {"爱奇艺", "com.qiyi.video"}, {"优酷", "com.youku.phone"},
            {"芒果tv", "com.hunantv.imgo.activity"},
            {"钉钉", "com.alibaba.android.rimet"}, {"dingtalk", "com.alibaba.android.rimet"},
            {"飞书", "com.ss.android.lark"}, {"企业微信", "com.tencent.wework"},
            {"微信读书", "com.tencent.weread"}, {"喜马拉雅", "com.ximalaya.ting.android"},
            {"keep", "com.gotokeep.keep"}, {"boss直聘", "com.hpbr.bosszhipin"},
            {"chrome", "com.android.chrome"}, {"谷歌浏览器", "com.android.chrome"},
            {"gmail", "com.google.android.gm"}, {"youtube", "com.google.android.youtube"},
            {"设置", "com.android.settings"}, {"系统设置", "com.android.settings"},
        };
        for (String[] e : m) APP_MAP.put(e[0], new String[] { e[1] });
        // 系统 app：各家包名不同（三星 / 谷歌 / AOSP / 小米 / OPPO·一加 / vivo / 华为·荣耀）
        String[] calc = { "com.sec.android.app.popupcalculator", "com.google.android.calculator", "com.android.calculator2",
                "com.miui.calculator", "com.coloros.calculator", "com.oplus.calculator", "com.android.bbkcalculator",
                "com.huawei.calculator", "com.hihonor.calculator" };
        String[] clock = { "com.sec.android.app.clockpackage", "com.google.android.deskclock", "com.android.deskclock",
                "com.coloros.alarmclock", "com.oplus.alarmclock", "com.oneplus.deskclock", "com.android.BBKClock",
                "com.huawei.deskclock", "com.hihonor.deskclock" };
        String[] calendar = { "com.samsung.android.calendar", "com.google.android.calendar", "com.android.calendar",
                "com.coloros.calendar", "com.oplus.calendar", "com.bbk.calendar", "com.huawei.calendar", "com.hihonor.calendar" };
        String[] camera = { "com.sec.android.app.camera", "com.google.android.GoogleCamera", "com.android.camera",
                "com.oplus.camera", "com.oppo.camera", "com.huawei.camera", "com.hihonor.camera", "com.android.camera2" };
        String[] gallery = { "com.sec.android.gallery3d", "com.miui.gallery", "com.coloros.gallery3d", "com.oplus.gallery3d",
                "com.vivo.gallery", "com.huawei.photos", "com.hihonor.photos", "com.android.gallery3d", "com.google.android.apps.photos" };
        String[] files = { "com.sec.android.app.myfiles", "com.android.fileexplorer", "com.coloros.filemanager", "com.oplus.filemanager",
                "com.android.filemanager", "com.huawei.hidisk", "com.hihonor.filemanager", "com.google.android.apps.nbu.files",
                "com.android.documentsui" };
        String[] settings = { "com.android.settings", "com.coloros.settings", "com.oplus.settings" };
        String[] dialer = { "com.samsung.android.dialer", "com.google.android.dialer", "com.android.dialer",
                "com.android.contacts", "com.huawei.contacts", "com.hihonor.contacts" };
        String[] sms = { "com.samsung.android.messaging", "com.google.android.apps.messaging", "com.android.mms",
                "com.android.messaging", "com.huawei.message", "com.hihonor.mms" };
        String[] contacts = { "com.samsung.android.app.contacts", "com.google.android.contacts", "com.android.contacts",
                "com.huawei.contacts", "com.hihonor.contacts" };
        String[] browser = { "com.sec.android.app.sbrowser", "com.android.browser", "com.heytap.browser", "com.vivo.browser",
                "com.huawei.browser", "com.hihonor.browser", "com.android.chrome" };
        Object[][] sys = {
            { calc, "计算器", "calculator" }, { clock, "时钟", "闹钟", "clock", "alarm" },
            { calendar, "日历", "calendar" }, { camera, "相机", "照相机", "camera" },
            { gallery, "相册", "图库", "gallery", "photos" }, { files, "我的文件", "文件管理", "文件管理器", "文件", "files", "my files" },
            { settings, "设置", "系统设置", "settings" }, { dialer, "电话", "拨号", "拨号盘", "phone", "dialer" },
            { sms, "信息", "短信", "messages", "sms" }, { contacts, "联系人", "通讯录", "contacts" },
            { browser, "浏览器", "三星浏览器", "browser", "internet" },
        };
        for (Object[] e : sys) for (int k = 1; k < e.length; k++) APP_MAP.put((String) e[k], (String[]) e[0]);
    }

    @Override public IBinder onBind(Intent i) { return null; }

    @Override public void onCreate() { super.onCreate(); installCrashReporter(this); ensureChannel(this); }

    /** 通道幂等创建：服务被系统单独重建（Activity 没起过）时也要有通道，否则 26+ 发不出通知。 */
    static void ensureChannel(Context ctx) { ensureChannel(ctx, false); }
    /** relabel=true：界面语言切换后只给【已存在】的通道换名称/说明（沿用其当前重要性，系统不会改用户的通知设置）。 */
    static void ensureChannel(Context ctx, boolean relabel) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) ctx.getSystemService(NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel old = nm.getNotificationChannel(CH_CONTROL);
        if ((old != null) == relabel) {
            NotificationChannel c = new NotificationChannel(CH_CONTROL, L.t(ctx, "手机操控", "Phone control"),
                    old != null ? old.getImportance() : NotificationManager.IMPORTANCE_LOW);
            c.setDescription(L.t(ctx, "Claude 可操控手机时常驻显示，点「停止操控」可随时关闭",
                    "Shown while Claude can control your phone. Tap “Stop control” to turn it off anytime."));
            c.setShowBadge(false);
            nm.createNotificationChannel(c);
        }
        old = nm.getNotificationChannel(CH_NOTIFY);
        if ((old != null) == relabel) {
            NotificationChannel c = new NotificationChannel(CH_NOTIFY, L.t(ctx, "操控提醒", "Phone control alerts"),
                    old != null ? old.getImportance() : NotificationManager.IMPORTANCE_HIGH);
            c.setDescription(L.t(ctx, "Claude 操控手机时发出的提醒：做完了、需要你解锁、无障碍被关了等",
                    "Alerts while Claude controls your phone, like when it’s done, needs you to unlock, or Accessibility is turned off"));
            nm.createNotificationChannel(c);
        }
    }

    /** 界面语言切换：常驻通知按新语言重发（同 id 替换，不新增）。 */
    static void refreshNotification(Context ctx) {
        if (!RUNNING) return;
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(ID_CONTROL, buildOngoing(ctx));
        } catch (Exception ignored) {}
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            notifyEstop();          // 告诉 PC：用户停了，拒掉这台的在途命令
            stopControl();
            return START_NOT_STICKY;
        }
        // specialUse（非 dataSync）：dataSync 在 A14 有 6h/24h 上限，长驻操控必然撞上。类型须与 manifest 一致。
        Notification n = buildOngoing(this);
        try {
            if (Build.VERSION.SDK_INT >= 34) startForeground(ID_CONTROL, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            else startForeground(ID_CONTROL, n);
        } catch (Exception e) { stopSelf(); return START_NOT_STICKY; }

        if (!running) {
            running = true; RUNNING = true;
            getSharedPreferences("bridge", MODE_PRIVATE).edit().putBoolean("phoneControlOn", true).apply();
            // 上一个进程死在「已切到 Bridge 输入法」的状态里：从 SP 捞回原输入法并武装空闲还原。
            try {
                if (isBridgeDefaultNow()) {
                    String saved = getSharedPreferences("bridge", MODE_PRIVATE).getString(SP_PREV_IME, null);
                    if (saved != null && !saved.isEmpty()) { prevImeId = saved; armImeRestore(); }
                }
            } catch (Exception ignored) {}
            worker = new Thread(this::loop);
            worker.start();
        }
        return START_STICKY;
    }

    private void loop() {
        SharedPreferences sp = getSharedPreferences("bridge", MODE_PRIVATE);
        String base = sp.getString("bridge-server", "");
        String token = sp.getString("bridge-token", null);
        if (base == null || base.isEmpty() || token == null || token.isEmpty()) { stopControl(); return; }
        base = base.replaceAll("/+$", "");

        int errCount = 0;
        while (running) {
            checkA11yHealth();
            try {
                JSONObject cmd = pollNext(base, token);
                if (cmd == null) { errCount = 0; continue; }   // 204 超时 → 立即重连长轮询
                String cmdId = cmd.optString("cmdId", "");
                String op = cmd.optString("op", "");
                JSONObject args = cmd.optJSONObject("args");
                if (args == null) args = new JSONObject();
                dispatch(base, token, cmdId, op, args);
                errCount = 0;
            } catch (Exception e) {
                if (!running) break;
                long backoff = Math.min(500L * (++errCount), 5000L);   // 网络抖动/隧道重连：退避，别空转烧电
                try { Thread.sleep(backoff); } catch (InterruptedException ie) { break; }
                // 连着失败：页面可能已经把服务器地址换到另一条线路 / 新地址了（地址自愈、多线路切换都只改 SharedPreferences），
                // 重读一次跟过去——以前地址只在循环开头读一遍，换线路后这里会一直打旧地址。
                if (errCount >= 2) {
                    String nb = sp.getString("bridge-server", "");
                    String nt = sp.getString("bridge-token", null);
                    if (nb != null && !nb.isEmpty()) base = nb.replaceAll("/+$", "");
                    if (nt != null && !nt.isEmpty()) token = nt;
                }
            }
        }
        stopControl();
    }

    // —— 设备身份与就绪位（随长轮询上报）——
    private static String enc(String s) { try { return URLEncoder.encode(s == null ? "" : s, "UTF-8"); } catch (Exception e) { return ""; } }
    private String deviceQuery() {
        return "device=" + enc(DeviceIdentity.id(this))
                + "&name=" + enc(DeviceIdentity.name(this))
                + "&model=" + enc(Build.MODEL)
                + "&android=" + enc(Build.VERSION.RELEASE)
                + "&code=" + appCode();
    }
    private String readyBits() {
        boolean acc = BridgeAccessibilityService.instance != null;
        return "a" + (acc ? 1 : 0) + "s" + (acc && Build.VERSION.SDK_INT >= 30 ? 1 : 0)
                + "i" + (imeEnabled() ? 1 : 0) + "d" + (isBridgeDefaultNow() ? 1 : 0)
                + "w" + (screenOn() ? 1 : 0) + "l" + (locked() ? 1 : 0) + "o" + (overlayOk() ? 1 : 0);
    }
    private long cachedCode = -1; private String cachedName = null;
    private long appCode() {
        if (cachedCode >= 0) return cachedCode;
        try {
            PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
            cachedName = pi.versionName;
            cachedCode = Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode;
        } catch (Exception e) { cachedCode = 0; }
        return cachedCode;
    }
    private boolean screenOn() {
        try { PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE); return pm == null || pm.isInteractive(); } catch (Exception e) { return true; }
    }
    private boolean locked() {
        try { KeyguardManager km = (KeyguardManager) getSystemService(KEYGUARD_SERVICE); return km != null && km.isKeyguardLocked(); } catch (Exception e) { return false; }
    }
    private boolean overlayOk() {
        try { return Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(this); } catch (Exception e) { return false; }
    }
    private boolean a11ySettingOn() {
        try {
            String flat = Settings.Secure.getString(getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
            if (flat == null || flat.isEmpty()) return false;
            String pkg = getPackageName();
            // 按类名比（同 MainActivity.isAccessibilityEnabled）：带包名后缀的包类名前缀不等于包名
            return flat.contains(pkg + "/" + BridgeAccessibilityService.class.getName()) || flat.contains(pkg + "/.BridgeAccessibilityService");
        } catch (Exception e) { return false; }
    }
    private boolean imeEnabled() {
        try {
            android.view.inputmethod.InputMethodManager imm = (android.view.inputmethod.InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
            if (imm == null) return false;
            for (android.view.inputmethod.InputMethodInfo info : imm.getEnabledInputMethodList())
                if (getPackageName().equals(info.getPackageName())) return true;
        } catch (Exception ignored) {}
        return false;
    }

    // 长轮询取下一条命令。200 → JSONObject；204 → null；其它/异常 → 抛（loop 退避）。
    private JSONObject pollNext(String base, String token) throws Exception {
        HttpURLConnection c = null;
        try {
            URL u = new URL(base + "/api/phone-control/next?wait=25000&" + deviceQuery() + "&r=" + readyBits());
            c = (HttpURLConnection) u.openConnection();
            c.setRequestMethod("GET");
            c.setRequestProperty("Authorization", "Bearer " + token);
            c.setRequestProperty("X-Bridge-Device", DeviceIdentity.id(this));
            c.setConnectTimeout(10000);
            c.setReadTimeout(32000);   // 必须 > 服务端 25s 挂起 + 余量
            int code = c.getResponseCode();
            if (code == 204) return null;
            if (code != 200) throw new Exception("next HTTP " + code);
            BufferedReader r = new BufferedReader(new InputStreamReader(c.getInputStream(), "UTF-8"));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = r.readLine()) != null) sb.append(line);
            r.close();
            return new JSONObject(sb.toString());
        } finally { if (c != null) c.disconnect(); }
    }

    // 分发：execOp 抛异常=失败、返回 JSONObject(可空)=成功，统一回传。
    private void dispatch(String base, String token, String cmdId, String op, JSONObject args) {
        try {
            driveShell(op);                              // 把真实操控活动映射到悬浮壳 HUD
            // 会遮挡/干扰胶囊回复窗的操作 → 排到回复窗自然消失后再执行（仅胶囊对话中生效，封顶防卡）
            if (interferesWithReply(op)) FloatingShellService.awaitReplyGap(REPLY_GAP_MAX_MS);
            JSONObject result = execOp(op, args);
            if (prevImeId != null) armImeRestore();     // 任务还在进行 → 「还键盘」顺延
            postResult(base, token, cmdId, true, result, null);
        } catch (Exception e) {
            try { postResult(base, token, cmdId, false, null, msgOf(e)); } catch (Exception ignored) {}
        }
    }
    private static String msgOf(Exception e) {
        String m = e.getMessage();
        return (m == null || m.isEmpty()) ? e.getClass().getSimpleName() : m;
    }

    // ———————————————————————— 当协调器，把操控活动驱动到悬浮壳 ————————————————————————
    private static final long SHELL_IDLE_MS = 3000;
    private static final long REPLY_GAP_MAX_MS = 3500;
    private static boolean interferesWithReply(String op) {
        switch (op) {
            case "screen": case "tap": case "long_press": case "swipe":
            case "scroll": case "input": case "key": return true;
            default: return false;
        }
    }
    private final Runnable idleDormant = () -> FloatingShellService.setAgentState("dormant");
    private void driveShell(String op) {
        if (!FloatingShellService.RUNNING || FloatingShellService.streamActive) return;
        String state = shellStateFor(op);
        if (state == null) return;
        if (state.equals("acting")) FloatingShellService.hideInput();
        FloatingShellService.setAgentState(state);
        mainHandler.removeCallbacks(idleDormant);
        mainHandler.postDelayed(idleDormant, SHELL_IDLE_MS);
    }
    private static String shellStateFor(String op) {
        switch (op) {
            case "screen": return "thinking";
            case "tap": case "long_press": case "swipe": case "scroll": case "input": case "key":
            case "open_app": case "open_url": case "open_settings": case "share":
            case "compose_sms": case "send_sms": case "dial": case "call":
                return "acting";
            default: return null;
        }
    }

    // ———————————————————————— op 执行 ————————————————————————
    private JSONObject execOp(String op, JSONObject args) throws Exception {
        switch (op) {
            case "ping": {
                JSONObject o = new JSONObject();
                o.put("pong", true); o.put("ts", System.currentTimeMillis());
                o.put("android", Build.VERSION.RELEASE); o.put("model", Build.MANUFACTURER + " " + Build.MODEL);
                o.put("device", DeviceIdentity.id(this)); o.put("name", DeviceIdentity.name(this));
                return o;
            }
            case "status":        return opStatus();
            case "open_app":      return opOpenApp(args);
            case "open_url":      return launchAndObserve(args, urlIntent(args.optString("url", "")));
            case "open_settings": return openSettings(args, args.optString("page", ""));
            case "share":         return launchAndObserve(args, shareIntent(args.optString("text", ""), args.optString("target", "")));
            case "clipboard_set": opClipboardSet(args.optString("text", "")); return null;
            case "clipboard_get": { JSONObject o = new JSONObject(); o.put("text", opClipboardGet()); return o; }
            case "notify":        opNotify(args.optString("title", ""), args.optString("text", "")); return null;
            case "compose_sms":   opComposeSms(args.optString("to", ""), args.optString("body", "")); return null;
            case "send_sms":      opSendSms(args.optString("to", ""), args.optString("body", "")); return null;
            case "dial":          opDial(args.optString("number", "")); return null;
            case "call":          opCall(args.optString("number", "")); return null;
            case "vibrate":       opVibrate(args.optInt("ms", 300)); return null;
            case "speak":         opSpeak(args.optString("text", "")); return null;
            // —— Tier 3 无障碍 ——
            case "screen":        return opScreen(args);
            case "tap":           return opTap(args, false);
            case "long_press":    return opTap(args, true);
            case "swipe":         return opSwipe(args);
            case "scroll":        return opScroll(args);
            case "input":         return opInput(args);
            case "key":           return opKey(args);
            case "wait":          Thread.sleep(Math.max(0, Math.min(args.optInt("ms", 500), 10000))); return null;
            // —— 高危确认：走悬浮胶囊 ✕/√ 卡片 ——
            case "confirm":       return opConfirm(args);
            default: throw new Exception("未知操作：" + op + "（该能力尚未在本版实现）");
        }
    }

    // —— 就绪自检（phone_devices 调）——
    private JSONObject opStatus() throws Exception {
        JSONObject o = new JSONObject();
        BridgeAccessibilityService acc = BridgeAccessibilityService.instance;
        o.put("a11y", acc != null);
        o.put("a11ySetting", a11ySettingOn());
        o.put("screenshot", acc != null && Build.VERSION.SDK_INT >= 30);
        o.put("imeEnabled", imeEnabled());
        o.put("imeDefault", isBridgeDefaultNow());
        o.put("imeAutoSwitch", Build.VERSION.SDK_INT >= 33 && acc != null);
        o.put("screenOn", screenOn());
        o.put("locked", locked());
        o.put("overlay", overlayOk());
        try {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null) o.put("batteryIgnored", pm.isIgnoringBatteryOptimizations(getPackageName()));
        } catch (Exception ignored) {}
        o.put("sms", checkSelfPermission(android.Manifest.permission.SEND_SMS) == PackageManager.PERMISSION_GRANTED);
        o.put("call", checkSelfPermission(android.Manifest.permission.CALL_PHONE) == PackageManager.PERMISSION_GRANTED);
        if (acc != null) {
            o.put("foreground", acc.foregroundPkg());
            int[] wh = acc.screenWH(); o.put("screenW", wh[0]); o.put("screenH", wh[1]);
        }
        appCode();
        o.put("appVersion", cachedName == null ? "" : cachedName); o.put("appCode", cachedCode);
        o.put("model", Build.MODEL); o.put("android", Build.VERSION.RELEASE);
        o.put("name", DeviceIdentity.name(this)); o.put("device", DeviceIdentity.id(this));
        // 电量 / 存储 / 网络：只读、无需新权限（不报 Wi-Fi 名——要定位权限，拿不到也不猜）；各自兜底，读不到就不带
        try { o.put("battery", batteryInfo()); } catch (Exception ignored) {}
        try { o.put("storage", storageInfo()); } catch (Exception ignored) {}
        try { o.put("network", networkInfo()); } catch (Exception ignored) {}
        return o;
    }
    private JSONObject batteryInfo() throws Exception {
        BatteryManager bm = (BatteryManager) getSystemService(BATTERY_SERVICE);
        int level = bm != null ? bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) : -1;
        Intent st = null;
        try { st = registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED)); } catch (Exception ignored) {}   // 粘性广播，null 接收者只取最近一份
        if ((level < 0 || level > 100) && st != null) {   // 个别机型 getIntProperty 回 Integer.MIN_VALUE
            int l = st.getIntExtra(BatteryManager.EXTRA_LEVEL, -1), sc = st.getIntExtra(BatteryManager.EXTRA_SCALE, -1);
            if (l >= 0 && sc > 0) level = Math.round(l * 100f / sc);
        }
        if (level < 0 || level > 100) return null;
        JSONObject b = new JSONObject();
        b.put("level", level);
        if (st != null) {
            int status = st.getIntExtra(BatteryManager.EXTRA_STATUS, -1);
            b.put("charging", status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL);
            b.put("full", status == BatteryManager.BATTERY_STATUS_FULL);
            int plug = st.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0);
            String p = plug == BatteryManager.BATTERY_PLUGGED_AC ? "ac" : plug == BatteryManager.BATTERY_PLUGGED_USB ? "usb"
                    : plug == BatteryManager.BATTERY_PLUGGED_WIRELESS ? "wireless" : plug == 8 ? "dock" : "";   // 8 = BATTERY_PLUGGED_DOCK（API 33）
            if (!p.isEmpty()) b.put("plugged", p);
            int t = st.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, Integer.MIN_VALUE);   // 0.1°C
            if (t > -400 && t < 1000) b.put("tempC", t / 10.0);
        } else if (bm != null && Build.VERSION.SDK_INT >= 23) {
            b.put("charging", bm.isCharging());
        }
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        if (pm != null) b.put("saver", pm.isPowerSaveMode());
        return b;
    }
    private JSONObject storageInfo() throws Exception {
        StatFs fs = new StatFs(Environment.getDataDirectory().getPath());
        long total = fs.getTotalBytes();
        // 总容量按系统设置里的口径（256 GB 机型显示 256，而不是分区实际的 2xx）：API 26+ 才有，拿不到用分区大小
        if (Build.VERSION.SDK_INT >= 26) {
            try {
                android.app.usage.StorageStatsManager ssm = (android.app.usage.StorageStatsManager) getSystemService(Context.STORAGE_STATS_SERVICE);
                if (ssm != null) { long t = ssm.getTotalBytes(android.os.storage.StorageManager.UUID_DEFAULT); if (t > 0) total = t; }
            } catch (Exception ignored) {}
        }
        JSONObject s = new JSONObject();
        s.put("totalBytes", total);
        s.put("freeBytes", fs.getAvailableBytes());
        return s;
    }
    private JSONObject networkInfo() throws Exception {
        ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
        if (cm == null) return null;
        JSONObject n = new JSONObject();
        Network net = cm.getActiveNetwork();
        NetworkCapabilities nc = net != null ? cm.getNetworkCapabilities(net) : null;
        if (nc == null) { n.put("type", "none"); return n; }
        boolean vpn = nc.hasTransport(NetworkCapabilities.TRANSPORT_VPN);
        String type = nc.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ? "wifi"
                : nc.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) ? "cellular"
                : nc.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) ? "ethernet"
                : vpn ? "vpn" : "other";
        n.put("type", type);
        if (vpn && !"vpn".equals(type)) n.put("vpn", true);
        n.put("metered", cm.isActiveNetworkMetered());
        n.put("validated", nc.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED));
        return n;
    }

    // ———————————————————————— Tier 3 无障碍分发 ————————————————————————
    private BridgeAccessibilityService requireAcc() throws Exception {
        BridgeAccessibilityService s = BridgeAccessibilityService.instance;
        if (s == null) {
            if (a11ySettingOn()) throw new Exception("无障碍开关是开着的，但服务没在运行（常见于更新 app 后或被系统停掉）——请在手机 设置 › 无障碍 › 已安装的应用 › The Bridge 里关掉再打开一次");
            throw new Exception("无障碍没开——读屏/点按需要它：手机 设置 › 无障碍 › 已安装的应用 › The Bridge 打开");
        }
        return s;
    }
    /** 熄屏/锁屏时无障碍只会对着锁屏操作：直接报错，并在手机上发通知请用户亮屏解锁。 */
    private long lastNeedUserAt = 0;
    private void requireInteractive() throws Exception {
        boolean on = screenOn(), lk = locked();
        if (on && !lk) return;
        long now = SystemClock.uptimeMillis();
        if (now - lastNeedUserAt > 60_000) {
            lastNeedUserAt = now;
            postAlert(ID_NEED_USER, L.t(this, "Claude 在等你解锁手机", "Claude is waiting for you to unlock your phone"),
                    L.t(this, "它要继续操作手机，请亮屏并解锁（解锁后回到对话里说一声「继续」）",
                            "Claude needs to keep using your phone. Turn on the screen and unlock it, then say “continue” in the chat."), null);
        }
        throw new Exception(on ? "手机锁屏中——需要用户解锁后才能操作（已在手机上发通知提醒）" : "手机熄屏了——需要用户亮屏解锁后才能操作（已在手机上发通知提醒）");
    }
    private static void merge(JSONObject into, JSONObject from) {
        if (from == null) return;
        Iterator<String> it = from.keys();
        while (it.hasNext()) { String k = it.next(); try { into.put(k, from.get(k)); } catch (Exception ignored) {} }
    }
    /**
     * 动作后的观察：等界面静下来，再按 observe 模式带回画面。
     * observe=both(默认)/elements/screenshot/none；旧 PC 只传 withScreen（=elements）。
     * sigBefore 给了就回报 changed（动作前后画面签名是否不同）。无障碍没开 → 只回空对象。
     */
    private JSONObject observeAfter(JSONObject args, String sigBefore, long maxSettleMs) throws Exception {
        return observeAfter(args, sigBefore, null, maxSettleMs, 0);
    }
    /** 元素签名没变、但动作前后的截图指纹差了这么多位（共 256 位）→ 算画面变了（网页/画布/视频）。真机上再调。 */
    private static final int PIX_CHANGED_BITS = 24;
    /**
     * pixBefore：动作前的截图指纹（pixIfFresh 取，可为 null）——元素签名相同而截图明显变了时回报 changed=true、changedBy=pixels。
     * sinceMs>0：打开类动作，只认动作之后来过的无障碍事件再算静止（见 awaitIdle 三参版）。
     */
    private JSONObject observeAfter(JSONObject args, String sigBefore, String pixBefore, long maxSettleMs, long sinceMs) throws Exception {
        String mode = args.has("observe") ? args.optString("observe", "both") : (args.optBoolean("withScreen", false) ? "elements" : "none");
        BridgeAccessibilityService s = BridgeAccessibilityService.instance;
        JSONObject o = new JSONObject();
        if (s == null || "none".equals(mode)) return o;
        if (!screenOn() || locked()) { o.put("note", "手机锁屏/熄屏中，没法看画面"); return o; }
        long[] st = sinceMs > 0 ? s.awaitIdle(350, maxSettleMs, sinceMs) : s.awaitIdle(350, maxSettleMs);
        boolean els = mode.equals("both") || mode.equals("elements");
        boolean shot = mode.equals("both") || mode.equals("screenshot");
        o = s.observe(true, shot, true, true, false);
        if (!els) o.remove("elements");
        JSONObject settle = new JSONObject(); settle.put("ms", st[0]); settle.put("quiet", st[1] == 1);
        o.put("settle", settle);
        if (sigBefore != null) {
            boolean changed = !sigBefore.equals(o.optString("sig"));
            if (!changed && pixBefore != null && BridgeAccessibilityService.pixDistance(pixBefore, o.optString("pix", null)) > PIX_CHANGED_BITS) {
                changed = true;
                o.put("changedBy", "pixels");
            }
            o.put("changed", changed);
        }
        return o;
    }
    /** 动作前的签名现算（lastSig 可能是很久以前、甚至别的会话那次观察的）；现算失败退回 lastSig。 */
    private static String sigNow(BridgeAccessibilityService s) {
        String q = s.quickSig();
        return q != null ? q : s.lastSig();
    }
    private JSONObject opScreen(JSONObject args) throws Exception {
        BridgeAccessibilityService s = requireAcc();
        requireInteractive();
        String format = args.optString("format", "elements");
        boolean clean = args.optBoolean("clean", false);
        boolean som = args.optBoolean("som", !clean);
        boolean grid = args.optBoolean("grid", !clean);
        boolean wantEls = !format.equals("screenshot");
        boolean wantShot = !format.equals("elements");
        JSONObject o = s.observe(true, wantShot, som, grid, clean);
        // 只要清单却一个元素都读不到（微信/游戏/自绘）→ 自动补一张截图，不然什么都看不见
        JSONArray els = o.optJSONArray("elements");
        if (!wantShot && (els == null || els.length() == 0)) o = s.observe(true, true, som, true, clean);
        if (!wantEls) o.remove("elements");
        return o;
    }
    private static String fmtCoord(double v) { return v <= 1.0 ? String.format(Locale.US, "%.2f", v) : String.valueOf((int) v); }
    private JSONObject opTap(JSONObject args, boolean longPress) throws Exception {
        BridgeAccessibilityService s = requireAcc();
        requireInteractive();
        String sigBefore = sigNow(s);
        String pixBefore = s.pixIfFresh(sigBefore);
        String by = args.optString("by", "index");
        int dur = args.optInt("durationMs", 650);
        String target;
        if (by.equals("text")) {
            if (longPress) throw new Exception("长按不支持按文字找，请用编号或坐标");
            target = s.tapText(args.optString("text", ""));
        } else if (by.equals("coord")) {
            double x = args.optDouble("x", -1), y = args.optDouble("y", -1);
            if (x < 0 || y < 0 || Double.isNaN(x) || Double.isNaN(y)) throw new Exception("按坐标点需要 x、y（0~1 屏幕比例，或像素）");
            boolean ok = longPress ? s.longPressXY(x, y, dur) : s.tapXY(x, y);
            if (!ok) throw new Exception((longPress ? "长按" : "点按") + "手势被系统拒绝");
            target = "坐标 (" + fmtCoord(x) + ", " + fmtCoord(y) + ")";
        } else {
            target = s.tapIndex(args.optInt("index", -1), longPress, dur);
        }
        JSONObject o = observeAfter(args, sigBefore, pixBefore, longPress ? 1500 : 2500, 0);
        o.put("target", target);
        return o;
    }
    private JSONObject opSwipe(JSONObject args) throws Exception {
        BridgeAccessibilityService s = requireAcc();
        requireInteractive();
        String sigBefore = sigNow(s);
        String pixBefore = s.pixIfFresh(sigBefore);
        boolean ok = s.swipe(args.optDouble("x1", 0), args.optDouble("y1", 0),
                args.optDouble("x2", 0), args.optDouble("y2", 0), args.optInt("durationMs", 350));
        if (!ok) throw new Exception("划动手势被系统拒绝");
        return observeAfter(args, sigBefore, pixBefore, 2000, 0);
    }
    private JSONObject opScroll(JSONObject args) throws Exception {
        BridgeAccessibilityService s = requireAcc();
        requireInteractive();
        String sigBefore = s.quickSig();   // 滚动要确切知道「有没有动」（没动=到头了），现算一次
        int index = args.has("index") && !args.isNull("index") ? args.optInt("index", -1) : -1;
        String pixBefore = s.pixIfFresh(sigBefore);
        String region = s.scroll(args.optString("direction", "down"), (float) args.optDouble("amount", 0.6), index);
        JSONObject o = observeAfter(args, sigBefore, pixBefore, 2000, 0);
        if (!o.has("sig") && sigBefore != null) {   // observe=none 也要回报动没动
            s.awaitIdle(300, 1500);
            String after = s.quickSig();
            if (after != null) o.put("changed", !sigBefore.equals(after));
        }
        o.put("region", region);
        return o;
    }
    private JSONObject opKey(JSONObject args) throws Exception {
        String key = args.optString("key", "");
        BridgeAccessibilityService s = requireAcc();
        String sigBefore = sigNow(s);
        String pixBefore = s.pixIfFresh(sigBefore);
        if ("enter".equals(key)) {
            requireInteractive();
            BridgeIME ime = BridgeIME.instance;
            boolean ok = false;
            if (isBridgeDefaultNow() && ime != null && ime.isActiveNow()) ok = ime.submit("enter");
            if (!ok) ok = s.imeEnter(s.focusedInput());
            if (!ok) throw new Exception("回车没按下去：当前没有接受回车的输入框（安卓 11 以下无障碍也按不了）——请点屏幕上的搜索/发送按钮");
        } else if (!s.global(key)) {
            throw new Exception("不支持的按键：" + key + "（支持 back/home/recents/notifications/enter）");
        }
        return observeAfter(args, sigBefore, pixBefore, 2000, 0);
    }

    // —— 输入：Bridge 输入法优先，无障碍兜底；两条路都回读核对，提交如实回报 ——
    private static class InputOutcome { String path; Boolean verified; boolean submitted; String submitNote; String imeReason; }
    /** 走 Bridge 输入法写入。成功返回 true 并填好 out；不行返回 false 并在 out.imeReason 写原因。 */
    private boolean tryIme(String text, boolean clear, String submit, AccessibilityNodeInfo target, InputOutcome out) {
        String why = ensureBridgeImeReason();
        if (why != null) { out.imeReason = why; return false; }
        BridgeIME ime = BridgeIME.instance;
        if (ime == null || !ime.isActiveNow()) { out.imeReason = "Bridge 输入法已切过去，但没有接上输入框（输入框没聚焦？先点一下它）"; return false; }
        if (!ime.commit(text, clear)) { out.imeReason = "Bridge 输入法提交文字失败"; return false; }
        out.path = "ime";
        try { Thread.sleep(80); } catch (InterruptedException ignored) {}
        String back = ime.readBack();
        if (back == null && target != null && BridgeAccessibilityService.instance != null) back = BridgeAccessibilityService.instance.readText(target);
        out.verified = back == null ? null : back.contains(text);
        if (!submit.isEmpty()) {
            out.submitted = ime.submit(submit);
            if (!out.submitted) out.submitNote = "输入法没能执行提交";
        }
        return true;
    }
    /** 走无障碍 SET_TEXT 写入并回读。成功返回 true；失败返回 false 并写明原因。 */
    private boolean tryA11y(String text, boolean clear, String submit, AccessibilityNodeInfo target, InputOutcome out, StringBuilder why) {
        BridgeAccessibilityService acc = BridgeAccessibilityService.instance;
        if (acc == null) { why.append("无障碍没开"); return false; }
        if (target == null) { why.append("没有聚焦的输入框（先点一下输入框）"); return false; }
        boolean ok = acc.setText(target, text, clear);
        try { Thread.sleep(120); } catch (InterruptedException ignored) {}
        String t = acc.readText(target);
        Boolean verified = t == null ? null : t.contains(text);
        if (!ok) { why.append("这个输入框拒绝无障碍写字"); return false; }
        if (Boolean.FALSE.equals(verified)) { why.append("无障碍写字后回读，输入框里没有这段文字（这个 app 屏蔽无障碍写字，常见于微信）"); return false; }
        out.path = "a11y"; out.verified = verified;
        if (!submit.isEmpty()) {
            out.submitted = acc.imeEnter(target);
            if (!out.submitted) out.submitNote = Build.VERSION.SDK_INT < 30 ? "安卓 11 以下无障碍不能按回车" : "这个输入框不接受无障碍回车";
        }
        return true;
    }
    private JSONObject opInput(JSONObject args) throws Exception {
        requireInteractive();
        String text = args.optString("text", "");
        boolean clear = args.optBoolean("clear", true);
        String submit = args.optString("submit", "");
        boolean byIndex = args.optString("by", "focused").equals("index");
        int index = args.optInt("index", -1);
        BridgeAccessibilityService acc = BridgeAccessibilityService.instance;
        String sigBefore = acc != null ? acc.lastSig() : null;
        AccessibilityNodeInfo target = null;
        if (acc != null) target = byIndex ? acc.nodeOfIndex(index) : acc.focusedInput();
        if (byIndex && target == null) throw new Exception("编号 " + index + " 不是有效的输入框——请先看画面拿输入框的编号");

        InputOutcome out = new InputOutcome();
        StringBuilder a11yWhy = new StringBuilder();
        boolean done;
        if (byIndex) {
            // 指定了编号：先直接往那个节点写；不行就点它聚焦，再走输入法
            done = tryA11y(text, clear, submit, target, out, a11yWhy);
            if (!done && acc != null) {
                try { acc.tapIndex(index, false, 0); Thread.sleep(350); } catch (Exception ignored) {}
                done = tryIme(text, clear, submit, acc.nodeOfIndex(index), out);
            }
        } else {
            done = tryIme(text, clear, submit, target, out);
            if (!done) done = tryA11y(text, clear, submit, target, out, a11yWhy);
        }
        if (!done) {
            throw new Exception("写不进去。Bridge 输入法：" + (out.imeReason == null ? "没试" : out.imeReason)
                    + "；无障碍：" + (a11yWhy.length() == 0 ? "没试" : a11yWhy)
                    + "。可改用 phone_clipboard_set + 长按输入框 + 点「粘贴」；或让用户在 bridge 设置 › 手机操控 里启用 Bridge 输入法。");
        }
        JSONObject o = observeAfter(args, sigBefore, 2000);
        o.put("path", out.path);
        if (out.verified != null) o.put("verified", out.verified.booleanValue());
        o.put("submitted", out.submitted);
        if (out.submitNote != null) o.put("submitNote", out.submitNote);
        if (out.imeReason != null) o.put("imeReason", out.imeReason);
        return o;
    }

    // —— 自动切换到 Bridge 输入法（结束后自动切回用户的输入法）——
    private boolean isBridgeDefaultNow() {
        try {
            String cur = Settings.Secure.getString(getContentResolver(), Settings.Secure.DEFAULT_INPUT_METHOD);
            return cur != null && cur.startsWith(getPackageName() + "/");
        } catch (Exception e) { return false; }
    }
    /** 确保 Bridge 输入法是当前输入法。返回 null=可以 commit；否则返回为什么不行（如实告诉 Claude/用户）。 */
    private String ensureBridgeImeReason() {
        if (!imeEnabled()) return "Bridge 输入法没在系统设置里启用（bridge 设置 › 手机操控 › Bridge 输入法）";
        if (isBridgeDefaultNow()) {
            for (int i = 0; i < 20 && BridgeIME.instance == null; i++) { try { Thread.sleep(100); } catch (Exception ignored) {} }
            return BridgeIME.instance != null ? null : "Bridge 输入法是当前输入法但没有启动（输入框没聚焦？）";
        }
        BridgeAccessibilityService acc = BridgeAccessibilityService.instance;
        if (acc == null) return "无障碍没开，没法自动切换到 Bridge 输入法";
        try {
            String cur = Settings.Secure.getString(getContentResolver(), Settings.Secure.DEFAULT_INPUT_METHOD);
            if (cur != null && !cur.startsWith(getPackageName() + "/")) {
                prevImeId = cur;
                try { getSharedPreferences("bridge", MODE_PRIVATE).edit().putString(SP_PREV_IME, cur).apply(); } catch (Exception ignored) {}
            }
            String bridgeId = getPackageName() + "/" + BridgeIME.class.getName();
            boolean switched = acc.switchIme(bridgeId);   // 安卓 13+：无障碍直接切，不弹选择器
            if (!switched) {
                if (Build.VERSION.SDK_INT >= 33) return "自动切换到 Bridge 输入法失败";
                android.view.inputmethod.InputMethodManager imm =
                        (android.view.inputmethod.InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
                if (imm == null) return "拿不到输入法管理器";
                imm.showInputMethodPicker();
                if (!acc.tapInImePicker(getString(R.string.ime_label), 3000)) return "安卓 13 以下只能靠选择器切换，没能点到 Bridge 输入法";
            }
            for (int i = 0; i < 30 && !(isBridgeDefaultNow() && BridgeIME.instance != null); i++) Thread.sleep(120);
            return (isBridgeDefaultNow() && BridgeIME.instance != null) ? null : "切换后 Bridge 输入法没有启动";
        } catch (Exception e) { return "切换输入法出错：" + msgOf(e); }
    }
    /** 切回用户原来的输入法（当前还是 Bridge 才切，避免覆盖用户中途自己换走的）。两条路都试。 */
    private void restorePrevIme() {
        try {
            if (!isBridgeDefaultNow()) { clearPrevIme(); return; }
            String target = prevImeId;
            if (target == null || target.isEmpty()) {
                try { target = getSharedPreferences("bridge", MODE_PRIVATE).getString(SP_PREV_IME, null); } catch (Exception ignored) {}
            }
            boolean ok = false;
            BridgeIME b = BridgeIME.instance;
            if (b != null) ok = b.switchTo(target);
            if (!ok) {
                BridgeAccessibilityService acc = BridgeAccessibilityService.instance;
                if (acc != null && target != null && !target.isEmpty()) ok = acc.switchIme(target);
            }
            if (ok) clearPrevIme();
        } catch (Exception ignored) {}
    }
    private void clearPrevIme() {
        prevImeId = null;
        try { getSharedPreferences("bridge", MODE_PRIVATE).edit().remove(SP_PREV_IME).apply(); } catch (Exception ignored) {}
    }
    private final Runnable imeRestore = this::restorePrevIme;
    private void armImeRestore() {
        mainHandler.removeCallbacks(imeRestore);
        mainHandler.postDelayed(imeRestore, IME_IDLE_MS);
    }

    // —— 无障碍健康：开过之后又没了（被系统停掉 / 更新 app 后失效）→ 发一条通知，别等 Claude 读屏失败才发现 ——
    private long a11yMissingSince = 0;
    private boolean a11yWarned = false;
    private void checkA11yHealth() {
        try {
            SharedPreferences sp = getSharedPreferences("bridge", MODE_PRIVATE);
            boolean bound = BridgeAccessibilityService.instance != null;
            if (bound) {
                if (!sp.getBoolean("a11yEverBound", false)) sp.edit().putBoolean("a11yEverBound", true).apply();
                a11yMissingSince = 0;
                if (a11yWarned) { a11yWarned = false; cancelAlert(ID_A11Y_OFF); }
                return;
            }
            if (!sp.getBoolean("a11yEverBound", false) || a11yWarned) return;
            long now = SystemClock.uptimeMillis();
            if (a11yMissingSince == 0) { a11yMissingSince = now; return; }
            if (now - a11yMissingSince < 20_000) return;
            a11yWarned = true;
            boolean settingOn = a11ySettingOn();
            // 点名「Bridge」：无障碍列表里显示的是 app 名（@string/app_name），不是品牌名 The Bridge。
            postAlert(ID_A11Y_OFF, L.t(this, "手机操控的无障碍失效了", "Phone control lost Accessibility access"),
                    settingOn ? L.t(this, "开关还开着但服务被系统停了：点这里，把 Bridge 的无障碍关掉再打开",
                                    "The switch is on, but the system stopped the service. Tap here, then turn Bridge off and back on in Accessibility.")
                              : L.t(this, "无障碍被关掉了，Claude 看不了屏也点不了：点这里重新打开",
                                    "Accessibility is off, so Claude can’t read or tap the screen. Tap here to turn it back on."),
                    new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
        } catch (Exception ignored) {}
    }
    private void postAlert(int id, String title, String text, Intent tapIntent) {
        try {
            if (Build.VERSION.SDK_INT >= 33
                    && checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return;
            Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CH_NOTIFY) : new Notification.Builder(this);
            // 默认打开主界面那支 + CLEAR_TOP：插件页压在主界面上面时光 SINGLE_TOP 不生效、会再建一个主界面（见 MainActivity.postNotif）；
            // 调用方给的 tapIntent 不动
            Intent it = tapIntent != null ? tapIntent : new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            PendingIntent pi = PendingIntent.getActivity(this, id, it, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            b.setSmallIcon(R.drawable.ic_stat_bridge).setContentTitle(title).setContentText(text)
             .setStyle(new Notification.BigTextStyle().bigText(text))
             .setAutoCancel(true).setContentIntent(pi);
            if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_HIGH);
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(id, b.build());
        } catch (Exception ignored) {}
    }
    private void cancelAlert(int id) {
        try { NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE); if (nm != null) nm.cancel(id); } catch (Exception ignored) {}
    }

    // —— 高危确认：悬浮胶囊展开 ✕/√ 卡片，阻塞等用户点 ——
    // 悬浮壳在线才走：否则抛错，PC 端据此回退到聊天里的 AskUserQuestion。返回 {confirmed:bool}（超时按未确认）。
    private JSONObject opConfirm(JSONObject args) throws Exception {
        if (!FloatingShellService.RUNNING) throw new Exception("悬浮外壳未开启");
        String q = args.optString("question", L.t(this, "确认执行该操作吗？", "Allow this action?"));
        String detail = args.optString("detail", "");
        String text = detail.isEmpty() ? q : q + "\n" + detail;
        mainHandler.removeCallbacks(idleDormant);
        final AtomicReference<Boolean> result = new AtomicReference<>(null);
        final CountDownLatch latch = new CountDownLatch(1);
        FloatingShellService.askConfirm(text, ok -> { result.compareAndSet(null, ok); latch.countDown(); });
        boolean answered = latch.await(120, TimeUnit.SECONDS);
        Boolean ok = result.get();
        mainHandler.postDelayed(idleDormant, SHELL_IDLE_MS);
        JSONObject o = new JSONObject();
        if (!answered || ok == null) { FloatingShellService.dismissConfirm(); o.put("confirmed", false); o.put("timedOut", true); }
        else o.put("confirmed", ok.booleanValue());
        return o;
    }

    // 从后台服务起 Activity 需 NEW_TASK；无应用处理/被拦时给可读错误。
    private void startActivitySafe(Intent i) throws Exception {
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try { startActivity(i); }
        catch (android.content.ActivityNotFoundException e) { throw new Exception("没有能处理该操作的应用"); }
        catch (SecurityException e) { throw new Exception("系统拦截了后台启动（请让 app 处于前台再试）"); }
    }

    private JSONObject opOpenApp(JSONObject args) throws Exception {
        String name = args.optString("app", "");
        if (name == null || name.trim().isEmpty()) throw new Exception("没给 app 名");
        PackageManager pm = getPackageManager();
        String pkg = resolvePackage(name.trim(), pm);
        if (pkg == null) {
            int seen = launcherSeen;
            throw new Exception("找不到 app：" + name + "（未安装，或名字对不上；可改用包名）"
                    + (seen >= 0 && seen < 10 ? "——系统可能限制了读取应用列表（只看到 " + seen + " 个桌面 app）：请在手机 设置 › 隐私 里允许 The Bridge 读取应用列表，或直接传包名" : ""));
        }
        Intent i = pm.getLaunchIntentForPackage(pkg);
        if (i == null) throw new Exception("该 app 无法启动：" + pkg);
        startActivitySafe(i);
        JSONObject o = new JSONObject();
        o.put("pkg", pkg);
        try { o.put("label", String.valueOf(pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)))); } catch (Exception ignored) {}
        // 等它真的到前台（有无障碍才看得见）：后台启动被系统拦、被锁屏挡住时如实回报
        BridgeAccessibilityService acc = BridgeAccessibilityService.instance;
        if (acc != null) {
            long t0 = SystemClock.uptimeMillis();
            boolean fg = false;
            while (SystemClock.uptimeMillis() - t0 < 6000) {
                List<String> pk = acc.appWindowPkgs();
                if (pk.contains(pkg)) { fg = true; break; }
                Thread.sleep(150);
            }
            o.put("foreground", fg);
            o.put("waitMs", SystemClock.uptimeMillis() - t0);
            merge(o, observeAfter(args, null, 3000));
        }
        return o;
    }
    private boolean isInstalled(PackageManager pm, String pkg) {
        try { pm.getPackageInfo(pkg, 0); return true; } catch (Exception e) { return false; }
    }
    /** 上次按名字找 app 时看到的桌面 app 个数（-1=没走到这步；偏少 = 系统多半限制了读取应用列表）。 */
    private volatile int launcherSeen = -1;
    private String resolvePackage(String name, PackageManager pm) {
        String key = name.toLowerCase();
        launcherSeen = -1;
        if (name.contains(".") && isInstalled(pm, name)) return name;          // ① 直接给的就是已装包名
        String[] mapped = APP_MAP.get(key);                                     // ② 内置映射：候选包按顺序取第一个已装且能启动的
        if (mapped != null) {
            for (String p : mapped) if (isInstalled(pm, p) && pm.getLaunchIntentForPackage(p) != null) return p;
        }
        try {   // ③ 按桌面图标的名字匹配：只查桌面可见的 app（getInstalledApplications 会被国行 ROM 的「读取应用列表」隐私权限拦下弹框）
            List<ResolveInfo> ris = pm.queryIntentActivities(new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0);
            launcherSeen = ris == null ? 0 : ris.size();
            String best = null;
            if (ris != null) {
                for (ResolveInfo ri : ris) {
                    if (ri.activityInfo == null || ri.activityInfo.packageName == null) continue;
                    String pkg = ri.activityInfo.packageName;
                    String label = String.valueOf(ri.loadLabel(pm)).toLowerCase();
                    if (label.isEmpty()) continue;
                    if (label.equals(key)) return pkg;
                    if (best == null && (label.contains(key) || key.contains(label))) best = pkg;
                }
            }
            if (best != null) return best;
        } catch (Exception e) { launcherSeen = 0; }
        return null;
    }

    /**
     * 打开类动作（open_url / open_settings / share）：发 intent 前记下前台，发出后等前台换掉、或目标 app 的窗口出现
     * （最多 6 秒），回报 foreground / waitMs / target，再按 observe 带回画面——不等的话常截到动作前的界面。
     * 前台一直没换（被选择器或系统框挡住 / 后台启动被拦）照实回报 foreground=false。
     * fallback：主 intent 没有应用能处理时改发它（可为 null）。
     */
    private JSONObject launchAndObserve(JSONObject args, Intent intent) throws Exception { return launchAndObserve(args, intent, null); }
    private JSONObject launchAndObserve(JSONObject args, Intent intent, Intent fallback) throws Exception {
        BridgeAccessibilityService acc = BridgeAccessibilityService.instance;
        String before = acc != null ? acc.foregroundPkg() : "";
        long sent = SystemClock.uptimeMillis();
        Intent used = intent;
        try { startActivitySafe(intent); }
        catch (Exception e) {
            if (fallback == null || !String.valueOf(e.getMessage()).contains("没有能处理")) throw e;
            used = fallback;
            startActivitySafe(fallback);
        }
        String target = null;
        try {
            if (used.getComponent() != null) target = used.getComponent().getPackageName();
            else if (used.getPackage() != null) target = used.getPackage();
            else {
                ResolveInfo ri = getPackageManager().resolveActivity(used, PackageManager.MATCH_DEFAULT_ONLY);
                if (ri != null && ri.activityInfo != null) target = ri.activityInfo.packageName;
            }
        } catch (Exception ignored) {}
        JSONObject o = new JSONObject();
        if (target != null) o.put("target", target);
        if (acc == null) return o;
        long t0 = SystemClock.uptimeMillis();
        boolean fg = false;
        while (SystemClock.uptimeMillis() - t0 < 6000) {
            String now = acc.foregroundPkg();
            if (now != null && !now.isEmpty() && !now.equals(before)) { fg = true; break; }
            // 目标就是当前前台（如浏览器里再开一个网址）：窗口在就算到了，页面加载交给下面按「动作后的事件」等静止
            if (target != null && acc.appWindowPkgs().contains(target)) { fg = true; break; }
            Thread.sleep(150);
        }
        o.put("foreground", fg);
        o.put("waitMs", SystemClock.uptimeMillis() - t0);
        merge(o, observeAfter(args, null, null, 3000, sent));
        return o;
    }

    private Intent urlIntent(String url) throws Exception {
        if (url == null || url.isEmpty()) throw new Exception("没给 url");
        return new Intent(Intent.ACTION_VIEW, Uri.parse(url));
    }

    /**
     * 设置页显式选处理方：三星上「存储」等 action 设置和「我的文件」都声明能处理，不指定会弹选择器或落到文件管理器。
     * 多个处理方时优先 com.android.settings，其次包名带 settings 的、三星设备维护（lool / sm）；挑不出就不指定。
     * 返回 null = 查得到但没有任何处理方（调用方换备选 action）；查询本身出错就原样返回，交给系统。
     */
    private Intent pickSettingsHandler(Intent i) {
        List<ResolveInfo> rs;
        try { rs = getPackageManager().queryIntentActivities(i, PackageManager.MATCH_DEFAULT_ONLY); }
        catch (Exception e) { return i; }
        if (rs == null || rs.isEmpty()) return null;
        if (rs.size() == 1) return i;
        ResolveInfo pick = null;
        int best = 0;
        for (ResolveInfo r : rs) {
            if (r.activityInfo == null || r.activityInfo.packageName == null) continue;
            String p = r.activityInfo.packageName;
            int score = "com.android.settings".equals(p) ? 3 : p.contains("settings") ? 2
                    : (p.startsWith("com.samsung.android.lool") || p.startsWith("com.samsung.android.sm")) ? 1 : 0;
            if (score > best) { best = score; pick = r; }
        }
        if (pick != null) i.setComponent(new ComponentName(pick.activityInfo.packageName, pick.activityInfo.name));
        return i;
    }

    private JSONObject openSettings(JSONObject args, String page) throws Exception {
        String p = page == null ? "" : page.trim().toLowerCase();
        String action, alt = null;
        switch (p) {
            case "wifi": case "wlan": case "无线": action = Settings.ACTION_WIFI_SETTINGS; break;
            case "bluetooth": case "蓝牙": action = Settings.ACTION_BLUETOOTH_SETTINGS; break;
            // 电池总览（各项耗电）；ACTION_BATTERY_SAVER_SETTINGS 只是「省电模式」子页，系统没有总览页再退回它
            case "battery": case "电池": case "电量": action = Intent.ACTION_POWER_USAGE_SUMMARY; alt = Settings.ACTION_BATTERY_SAVER_SETTINGS; break;
            case "location": case "定位": action = Settings.ACTION_LOCATION_SOURCE_SETTINGS; break;
            case "data": case "流量": case "mobile": action = Settings.ACTION_DATA_USAGE_SETTINGS; break;
            case "display": case "显示": action = Settings.ACTION_DISPLAY_SETTINGS; break;
            case "sound": case "声音": action = Settings.ACTION_SOUND_SETTINGS; break;
            case "app": case "apps": case "应用": case "应用列表": action = Settings.ACTION_APPLICATION_SETTINGS; break;
            case "nfc": action = Settings.ACTION_NFC_SETTINGS; break;
            case "hotspot": case "热点": action = Settings.ACTION_WIRELESS_SETTINGS; break;
            case "accessibility": case "无障碍": action = Settings.ACTION_ACCESSIBILITY_SETTINGS; break;
            case "input": case "ime": case "输入法": action = Settings.ACTION_INPUT_METHOD_SETTINGS; break;
            case "storage": case "存储": action = Settings.ACTION_INTERNAL_STORAGE_SETTINGS; break;
            default: action = Settings.ACTION_SETTINGS;
        }
        Intent i = pickSettingsHandler(new Intent(action));
        if (i != null) return launchAndObserve(args, i, alt != null ? new Intent(alt) : null);
        if (alt != null) {
            Intent a = pickSettingsHandler(new Intent(alt));
            if (a != null) return launchAndObserve(args, a);
        }
        // 查不到处理方（个别 ROM 连查询也拦）：主 action 照发，没有应用处理再退回备选
        return launchAndObserve(args, new Intent(action), alt != null ? new Intent(alt) : null);
    }

    private Intent shareIntent(String text, String target) throws Exception {
        if (text == null || text.isEmpty()) throw new Exception("没给分享内容");
        Intent send = new Intent(Intent.ACTION_SEND);
        send.setType("text/plain");
        send.putExtra(Intent.EXTRA_TEXT, text);
        if (target != null && !target.isEmpty()) {
            String pkg = resolvePackage(target.trim(), getPackageManager());
            if (pkg != null) { send.setPackage(pkg); return send; }
        }
        return Intent.createChooser(send, L.t(this, "分享", "Share"));
    }

    private void opClipboardSet(String text) throws Exception {
        runOnMainSync(() -> {
            ClipboardManager cm = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
            if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("bridge", text == null ? "" : text));
        });
    }
    private String opClipboardGet() {
        final String[] out = {""};
        try {
            runOnMainSync(() -> {
                ClipboardManager cm = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
                if (cm == null) return;
                ClipData c = cm.getPrimaryClip();
                if (c != null && c.getItemCount() > 0) {
                    CharSequence t = c.getItemAt(0).coerceToText(PhoneControlService.this);
                    out[0] = t == null ? "" : t.toString();
                }
            });
        } catch (Exception ignored) {}
        return out[0];
    }

    private void opNotify(String title, String text) {
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return;
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CH_NOTIFY) : new Notification.Builder(this);
        PendingIntent pi = PendingIntent.getActivity(this, 0,
                new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP),   // CLEAR_TOP 同 postNotif
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        b.setSmallIcon(R.drawable.ic_stat_bridge)
         .setContentTitle(title == null || title.isEmpty() ? "Claude" : title)
         .setContentText(text == null ? "" : text)
         .setStyle(new Notification.BigTextStyle().bigText(text == null ? "" : text))
         .setAutoCancel(true).setContentIntent(pi);
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_DEFAULT);
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null) nm.notify((int) (System.currentTimeMillis() % 100000), b.build());
    }

    private void opComposeSms(String to, String body) throws Exception {
        Intent i = new Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:" + Uri.encode(to == null ? "" : to)));
        if (body != null) i.putExtra("sms_body", body);
        startActivitySafe(i);
    }
    private void opSendSms(String to, String body) throws Exception {
        if (checkSelfPermission(android.Manifest.permission.SEND_SMS) != PackageManager.PERMISSION_GRANTED)
            throw new Exception("没有短信权限(SEND_SMS)——请在 app 里重新开启「手机操控」授予，或去系统设置授予后重试");
        if (to == null || to.isEmpty() || body == null || body.isEmpty()) throw new Exception("收件人或内容为空");
        android.telephony.SmsManager sm = android.telephony.SmsManager.getDefault();
        java.util.ArrayList<String> parts = sm.divideMessage(body);
        if (parts.size() > 1) sm.sendMultipartTextMessage(to, null, parts, null, null);
        else sm.sendTextMessage(to, null, body, null, null);
    }
    private void opDial(String number) throws Exception {
        startActivitySafe(new Intent(Intent.ACTION_DIAL, Uri.parse("tel:" + Uri.encode(number == null ? "" : number))));
    }
    private void opCall(String number) throws Exception {
        if (checkSelfPermission(android.Manifest.permission.CALL_PHONE) != PackageManager.PERMISSION_GRANTED)
            throw new Exception("没有电话权限(CALL_PHONE)——请在 app 里授予后重试");
        if (number == null || number.isEmpty()) throw new Exception("号码为空");
        startActivitySafe(new Intent(Intent.ACTION_CALL, Uri.parse("tel:" + Uri.encode(number))));
    }

    private void opVibrate(int ms) {
        try {
            android.os.Vibrator v;
            if (Build.VERSION.SDK_INT >= 31) {
                android.os.VibratorManager vm = (android.os.VibratorManager) getSystemService(VIBRATOR_MANAGER_SERVICE);
                v = vm == null ? null : vm.getDefaultVibrator();
            } else {
                v = (android.os.Vibrator) getSystemService(VIBRATOR_SERVICE);
            }
            if (v == null) return;
            if (Build.VERSION.SDK_INT >= 26)
                v.vibrate(android.os.VibrationEffect.createOneShot(ms, android.os.VibrationEffect.DEFAULT_AMPLITUDE));
            else v.vibrate(ms);
        } catch (Exception ignored) {}
    }

    private void opSpeak(String text) throws Exception {
        if (text == null || text.isEmpty()) return;
        final String t = text;
        runOnMainSync(() -> {
            if (tts == null) {
                tts = new android.speech.tts.TextToSpeech(getApplicationContext(), status -> {
                    ttsReady = (status == android.speech.tts.TextToSpeech.SUCCESS);
                    if (ttsReady) { try { tts.setLanguage(Locale.CHINESE); } catch (Exception ignored) {} }
                });
            }
            if (ttsReady) tts.speak(t, android.speech.tts.TextToSpeech.QUEUE_FLUSH, null, "pc");
            else mainHandler.postDelayed(() -> {
                try { if (tts != null) { try { tts.setLanguage(Locale.CHINESE); } catch (Exception ignored) {} tts.speak(t, android.speech.tts.TextToSpeech.QUEUE_FLUSH, null, "pc"); } } catch (Exception ignored) {}
            }, 900);
        });
    }

    // 在主线程跑（剪贴板/TTS 需 Looper），同步等结果。
    private void runOnMainSync(Runnable r) throws Exception {
        if (Looper.myLooper() == Looper.getMainLooper()) { r.run(); return; }
        final CountDownLatch latch = new CountDownLatch(1);
        final RuntimeException[] err = {null};
        mainHandler.post(() -> { try { r.run(); } catch (RuntimeException e) { err[0] = e; } finally { latch.countDown(); } });
        if (!latch.await(8, TimeUnit.SECONDS)) throw new Exception("主线程操作超时");
        if (err[0] != null) throw err[0];
    }

    // 用户点「停止操控」：推 estop 事件给 PC，让它拒掉这台的在途命令（best-effort，不阻塞停止）。
    private void notifyEstop() { new Thread(() -> postEvent(getApplicationContext(), "estop", null)).start(); }

    // 给 PC 推一个事件（estop / crash）。同步小请求，2.5s 超时。读 SharedPreferences 自取地址+token。
    static void postEvent(Context ctx, String type, String stack) {
        try {
            SharedPreferences sp = ctx.getSharedPreferences("bridge", Context.MODE_PRIVATE);
            String base = sp.getString("bridge-server", "");
            String token = sp.getString("bridge-token", null);
            if (base == null || base.isEmpty() || token == null || token.isEmpty()) return;
            base = base.replaceAll("/+$", "");
            String dev = DeviceIdentity.id(ctx);
            HttpURLConnection c = (HttpURLConnection) new URL(base + "/api/phone-control/event?device=" + enc(dev)).openConnection();
            c.setRequestMethod("POST");
            c.setRequestProperty("Authorization", "Bearer " + token);
            c.setRequestProperty("X-Bridge-Device", dev);
            c.setRequestProperty("Content-Type", "application/json");
            c.setConnectTimeout(2500); c.setReadTimeout(2500); c.setDoOutput(true);
            JSONObject b = new JSONObject(); b.put("type", type); if (stack != null) b.put("stack", stack);
            OutputStream os = c.getOutputStream(); os.write(b.toString().getBytes("UTF-8")); os.close();
            c.getResponseCode(); c.disconnect();
        } catch (Exception ignored) {}
    }

    // 崩溃上报：进程任何线程未捕获异常 → 把堆栈 POST 回 PC 记日志（无 adb 也能远程定位），再交还原 handler。
    private static boolean crashHooked = false;
    static synchronized void installCrashReporter(Context ctx) {
        if (crashHooked) return; crashHooked = true;
        final Context app = ctx.getApplicationContext();
        final Thread.UncaughtExceptionHandler prev = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler((t, e) -> {
            try {
                java.io.StringWriter sw = new java.io.StringWriter();
                e.printStackTrace(new java.io.PrintWriter(sw));
                final String stack = "thread=" + t.getName() + "\n" + sw.toString();
                Thread poster = new Thread(() -> postEvent(app, "crash", stack));
                poster.start();
                try { poster.join(2500); } catch (InterruptedException ignored) {}
            } catch (Throwable ignored) {}
            if (prev != null) prev.uncaughtException(t, e);
        });
    }

    // 任务被划走：尽力重启自己（整进程被杀时 START_STICKY 兜底）。
    @Override public void onTaskRemoved(Intent rootIntent) {
        if (running) {
            try {
                Intent i = new Intent(getApplicationContext(), PhoneControlService.class);
                if (Build.VERSION.SDK_INT >= 26) getApplicationContext().startForegroundService(i);
                else getApplicationContext().startService(i);
            } catch (Exception ignored) {}
        }
        super.onTaskRemoved(rootIntent);
    }

    private void postResult(String base, String token, String cmdId, boolean ok, JSONObject result, String error) throws Exception {
        HttpURLConnection c = null;
        try {
            String dev = DeviceIdentity.id(this);
            URL u = new URL(base + "/api/phone-control/result?device=" + enc(dev));
            c = (HttpURLConnection) u.openConnection();
            c.setRequestMethod("POST");
            c.setRequestProperty("Authorization", "Bearer " + token);
            c.setRequestProperty("X-Bridge-Device", dev);
            c.setRequestProperty("Content-Type", "application/json");
            c.setConnectTimeout(10000);
            c.setReadTimeout(20000);
            c.setDoOutput(true);
            JSONObject body = new JSONObject();
            body.put("cmdId", cmdId);
            body.put("ok", ok);
            if (result != null) body.put("result", result);
            if (error != null) body.put("error", error);
            byte[] data = body.toString().getBytes("UTF-8");
            OutputStream os = c.getOutputStream();
            os.write(data);
            os.close();
            c.getResponseCode();   // 触发实际发送
        } finally { if (c != null) c.disconnect(); }
    }

    // —— 通知（常驻 + 「停止操控」动作）——
    // static + ctx：界面语言切换时 refreshNotification 从 Activity 侧重发同一条（PendingIntent 身份与 ctx 无关）。
    private static Notification buildOngoing(Context ctx) {
        // CLEAR_TOP：插件页压在主界面上面时光 SINGLE_TOP 不生效、会再建一个主界面（见 MainActivity.postNotif）
        Intent open = new Intent(ctx, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPi = PendingIntent.getActivity(ctx, 0, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent stop = new Intent(ctx, PhoneControlService.class).setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(ctx, 1, stop,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(ctx, CH_CONTROL) : new Notification.Builder(ctx);
        b.setSmallIcon(R.drawable.ic_stat_bridge)
         .setContentTitle(L.t(ctx, "Claude 可操控这台手机", "Claude can control this phone"))
         .setContentText(DeviceIdentity.name(ctx) + L.t(ctx, " · 点此打开 app · 或点「停止操控」", " · Tap to open the app, or tap “Stop control”"))
         .setOngoing(true).setOnlyAlertOnce(true)
         .setContentIntent(openPi)
         .addAction(new Notification.Action.Builder(
                 android.R.drawable.ic_menu_close_clear_cancel, L.t(ctx, "停止操控", "Stop control"), stopPi).build());
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_LOW);
        return b.build();
    }

    private void stopControl() {
        running = false; RUNNING = false;
        try { getSharedPreferences("bridge", MODE_PRIVATE).edit().putBoolean("phoneControlOn", false).apply(); } catch (Exception ignored) {}
        try { mainHandler.removeCallbacks(idleDormant); FloatingShellService.setAgentState("dormant"); } catch (Exception ignored) {}
        try { mainHandler.removeCallbacks(imeRestore); } catch (Exception ignored) {}
        restorePrevIme();
        if (worker != null) worker.interrupt();
        try { stopForeground(STOP_FOREGROUND_REMOVE); } catch (Exception ignored) {}
        stopSelf();
    }

    /** 前台服务被系统判超时（specialUse 正常不会触发，留作兜底）：必须自行停服，否则系统直接崩。 */
    @Override public void onTimeout(int startId) {
        try { opNotify(L.t(this, "手机操控已暂停", "Phone control paused"),
                L.t(this, "系统限制了后台运行时长，请回到 app 重新开启操控",
                        "The system limited how long it can run in the background. Open the app to turn phone control back on.")); } catch (Exception ignored) {}
        try { notifyEstop(); } catch (Exception ignored) {}
        stopControl();
    }

    @Override public void onDestroy() {
        running = false; RUNNING = false;
        // 服务被回收时也要把键盘还给用户——否则用户在任何 app 里都打不了字。
        try { mainHandler.removeCallbacks(imeRestore); } catch (Exception ignored) {}
        try { restorePrevIme(); } catch (Exception ignored) {}
        if (worker != null) worker.interrupt();
        try { if (tts != null) { tts.stop(); tts.shutdown(); tts = null; } } catch (Exception ignored) {}
        super.onDestroy();
    }
}
