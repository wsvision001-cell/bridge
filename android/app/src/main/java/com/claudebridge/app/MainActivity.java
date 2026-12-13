package com.claudebridge.app;

import android.app.Activity;
import android.app.DownloadManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.database.Cursor;
import android.content.res.Resources;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Point;
import android.media.MediaMetadataRetriever;
import android.os.Build;
import android.os.Environment;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.util.Log;
import android.net.Uri;
import android.os.Bundle;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.provider.Settings;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.URLUtil;
import android.widget.FrameLayout;
import android.widget.Toast;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;

/**
 * The Bridge 离线壳。
 *
 * 前端（HTML/JS/CSS/图/视频/wasm）打包在 assets/www/ 里，由 shouldInterceptRequest
 * 以本地 https 源 https://appassets.androidplatform.net/ 提供，所以界面在任何网速下
 * 都本地秒开、不再从隧道拉 7.8MB。只有聊天数据（/api/*）走网络打到 PC —— PC 地址由
 * 前端自己管（首次在「连接电脑」层填，存 localStorage）。本壳不再持有任何 URL。
 */
public class MainActivity extends Activity {

    private static final String APP_HOST = "appassets.androidplatform.net";
    private LanProxy lanProxy;
    private static final String INDEX_URL = "https://" + APP_HOST + "/app/index.html";
    private static final int FILE_CHOOSER = 1001;
    private static final int LOCAL_PICK = 1003;   // SAF 选「本地工作空间」根文件夹
    private static final int UPLOAD_PICK = 1013;  // 工作空间「上传文件」：原生选文件 → UploadService
    private static final int TONE_PICK = 1014;    // 设置 › 通用 › 通知 › 提示音 › 手机铃声：系统铃声选择器
    // 点会话消息通知进来、页面还没起好时先记下要打开的会话（网页 initNotices 经 takeOpenSession 取走）
    private static volatile String pendingOpenSession = null;
    // 选择器打开期间 Activity 可能被重建：上传参数放静态字段，回来时照样接得上
    private static String pendingUploadOpts;
    // 插件页宿主能力：插件页（PluginPageActivity，没有原生桥）拦下 bridge-host:// 交过来的
    // 中转请求 {req,kind,plugin}。onResume 派发给网页（window.__bridgePluginHost）；网页还没起好就留着，起来后经 takePluginHost 取。
    // nav（跳转）与 pick（选择器）两类交接走同一条路：插件页以 ACTION_PLUGIN_HOST + REORDER_TO_FRONT 把主界面提上来、
    // 自己留在后面不销毁（跳过去之后按返回要能回到插件页）。
    // intent 只记下（onCreate / onNewIntent），派发等 onResume 真回到前台。
    static final String ACTION_PLUGIN_HOST = "com.claudebridge.app.PLUGIN_HOST";
    static final String EXTRA_PLUGIN_HOST = "pluginHost";
    private static final Object PLUGIN_HOST_LOCK = new Object();
    private static volatile String pendingPluginHost = null;
    private String hostInFlight;   // 正在 evaluateJavascript 的那条：onResume 连着来两次别派两遍（只在 UI 线程读写）
    // 当前插件页（openPluginPage 时记下）：resumePluginPage 凭它把插件页切回前台，实例被系统回收了就按它重建。
    // 插件页真关掉（它自己 finish，或系统替它收尾）时按编号清掉，免得把用户已经关掉的页面又弹出来。只在 UI 线程写；
    // plugUrl 是 volatile：hasPluginPage 跑在 JavaBridge 线程上要读它。
    private static volatile String plugUrl;
    private static String plugTitle;
    private static boolean plugDark = true;
    private static long plugSeq;
    private static boolean plugResumeWanted;   // 网页要切回插件页时主界面不在前台（系统选择器还盖着）：等 onResume 再切
    // 任务栈里压着一条实例已被回收的插件页记录（PluginPageActivity.hasDeadRecord）时，先清扫、等清扫完的那次 onResume 再做下一步：
    // 清扫是一次 startActivity，紧跟着再开新页的话，被提上来的那条压在新页下面不会被建出来，要等新页关掉才轮到它收尾。
    private static boolean plugSweepWanted;      // 还要清扫一次（主界面不在前台时攒着）
    private static boolean plugOpenAfterSweep;   // 清扫完按当前记录开插件页（openPluginPage 撞上死记录时）
    private static final int AGENT_NOTIF_ID = 7001;   // 固定 id：agent 进度快照（更新即替换、不堆叠）

    private WebView web;
    // 系统启动画面（API 31+）：退场监听里接管它，等网页首帧画出（AndroidStore.bootPainted）再撤——
    // 网页首帧画的是同一枚标记、同一个位置（index.html 问 splashMarkUnit 要大小），交接时画面不变。
    private android.window.SplashScreenView splashView;
    private float splashUnitSent = 0f;   // 已经告诉网页的标记大小（splashMarkUnit），启动画面交过来时核对
    /** res/drawable/ic_splash_mark.xml 里标记相对 108 画布的缩放（两处必须一致） */
    static final float SPLASH_MARK_SCALE = 0.8f;

    /** 启动画面上标记每个 108 网格单位多少 dp。系统把启动图标视图的边长对应到画布中间那 72 格（自适应图标的可见区），
        「无底色图标」的视图边长是 starting_surface_icon_size × 1.2（AOSP SplashscreenContentDrawer 的 NO_BACKGROUND_SCALE）。 */
    private float splashUnitFor(float iconDp) { return iconDp / 72f * SPLASH_MARK_SCALE; }
    private float splashIconDpGuess() {
        try {
            int id = Resources.getSystem().getIdentifier("starting_surface_icon_size", "dimen", "android");
            if (id != 0) return Resources.getSystem().getDimension(id) / getResources().getDisplayMetrics().density * 1.2f;
        } catch (Exception ignored) {}
        return 192f;
    }
    private ValueCallback<Uri[]> fileCallback;
    private boolean fileChooserPhotos;   // 本次选择走的是系统照片选择器（不记「上次所在文件夹」）
    // 文件选择器「上次所在文件夹」：记在 pref pickDir，下次经 EXTRA_INITIAL_URI 直接打开到那里。
    // 不记的话系统 DocumentsUI 按调用方回落到它自己的「上次访问」——也就是授权本地位置
    // （ACTION_OPEN_DOCUMENT_TREE）时停留的那个文件夹，于是每次发文件都被带回工作空间常驻目录。
    private static final String PICK_DIR_PREF = "pickDir";
    private static final String EXT_STORAGE_AUTH = "com.android.externalstorage.documents";
    private static final int CAMERA_PERM = 1006;      // 「扫一扫」相机运行时权限
    private PermissionRequest pendingCameraRequest;    // 等系统权限弹窗结果的 WebView 相机请求
    private static final int AUDIO_PERM = 1022;        // Antigravity 原生语音输入 WebView 麦克风运行时权限
    private PermissionRequest pendingAudioRequest;     // 等系统权限弹窗结果的 WebView 麦克风请求
    private static final int VOICE_PERM = 1023;        // Antigravity 原生录音器（VoiceRecorder）运行时权限
    private VoiceRecorder voiceRec;                    // 原生 AudioRecord 录音器（前端经 window.BridgeVoice 驱动）
    private volatile String pendingVoiceToken = null;  // 等权限弹窗结果时要开始的原生录音 token
    private static final int SCAN_PERM = 1012;         // 原生「扫一扫」相机（ScanCamera）的运行时权限
    private ScanCamera scanCam;                        // 原生扫码相机（前端经 window.BridgeScan 驱动）
    private String pendingScanCam = null;              // 等权限弹窗结果时要开的相机
    // 已授权的本地工作空间根【列表】（多根）。每根 = SAF 文件夹(mode=saf, treeUri) 或 整机存储(mode=all)。
    // 持久化为 SharedPreferences "localRoots" 的 JSON 数组；根 id 用 "@rN"/"@all"（@ 前缀避免与真实文件名冲突）。
    private final java.util.List<LocalRoot> localRoots = new java.util.ArrayList<>();
    private int localRootSeq = 0;   // "@rN" 递增计数（持久化 "localRootSeq"），移除根不回收 id
    private boolean pendingAllFiles = false;   // 已跳系统设置请求「所有文件访问」，等 onResume 回来确认
    private boolean pendingOverlay = false;     // 已跳系统设置请求「显示在其它应用上层」，等 onResume 回来确认（Phase E 悬浮外壳）
    private static final int GALLERY_PERM = 1021;      // 「存到相册」在 Android 9 及以下要的 WRITE_EXTERNAL_STORAGE
    // 等权限弹窗结果的 [rel, token] 队列：弹窗期间又点了「存到相册」的排在后面，结果出来一起兑现（不再互相覆盖 token）
    private final java.util.ArrayList<String[]> pendingGallery = new java.util.ArrayList<>();
    // 本地媒体的零星后台活（读 EXIF / 存相册 / 设壁纸前的解析）：固定 3 条线程 + 有界队列，连点也不会一次开几十条线程；
    // 排满了直接回失败（前端提示），不无限堆积
    private static final java.util.concurrent.ThreadPoolExecutor LOCAL_IO = newLocalIo();
    private static java.util.concurrent.ThreadPoolExecutor newLocalIo() {
        java.util.concurrent.ThreadPoolExecutor ex = new java.util.concurrent.ThreadPoolExecutor(3, 3, 30, java.util.concurrent.TimeUnit.SECONDS,
                new java.util.concurrent.LinkedBlockingQueue<>(24), r -> { Thread t = new Thread(r, "bridge-local-io"); t.setDaemon(true); return t; });
        ex.allowCoreThreadTimeOut(true);
        return ex;
    }
    /** 交给 LOCAL_IO 跑；队列满（被拒）返回 false，调用方自己回失败。 */
    private static boolean localIo(Runnable r) {
        try { LOCAL_IO.execute(r); return true; }
        catch (java.util.concurrent.RejectedExecutionException e) { Log.w(LocalMedia.TAG, "local io busy, rejected"); return false; }
    }
    private boolean actStopped = false;   // onStop 之后、onStart 之前（画中画小窗被关掉的判据，见 onPictureInPictureModeChanged）
    // 画中画（查看器里的视频）：pipAuto = 正在播、按 Home 离开时自动进 PiP（API 31+ 交给系统 setAutoEnterEnabled，
    // 26–30 走 onUserLeaveHint）；pipW/pipH = 视频宽高比；pipExitAt = 上次退出 PiP 的时刻（区分「放大回来」与「关掉小窗」）
    private volatile boolean pipAuto = false;
    private volatile int pipW = 16, pipH = 9;
    private long pipExitAt = 0;

    // edge-to-edge：系统栏 inset（CSS px），注入给前端做安全边距（--sat/--sab）。
    private int cssInsetTop = 0;
    private int cssInsetBottom = 0;
    // 摄像头挖孔矩形（CSS px），注入给助手球做「灵动岛从挖孔长出」定位（--cutout-*）；无挖孔为 -1。
    private int cutoutX = -1, cutoutY = -1, cutoutW = -1, cutoutH = -1;
    // 摄像头挖孔【精确轮廓】(API31+ getCutoutPath 拍平的 CSS px 多边形点集 JSON，做真灵动岛)；无则 "null"。
    private String cutoutPathJson = "null";

    private void injectInsets() {
        if (web == null) return;
        // 注入后广播事件——JS 侧需要读数值的组件（如 LoginCard 几何）监听它，
        // 纯 CSS var() 引用则即时生效无需事件。
        String cut = cutoutW > 0
                ? "document.documentElement.style.setProperty('--cutout-x','" + cutoutX + "');" +
                  "document.documentElement.style.setProperty('--cutout-y','" + cutoutY + "');" +
                  "document.documentElement.style.setProperty('--cutout-w','" + cutoutW + "');" +
                  "document.documentElement.style.setProperty('--cutout-h','" + cutoutH + "');"
                : "document.documentElement.style.removeProperty('--cutout-w');";
        web.evaluateJavascript(
                "document.documentElement.style.setProperty('--sat','" + cssInsetTop + "px');" +
                "document.documentElement.style.setProperty('--sab','" + cssInsetBottom + "px');" + cut +
                "try{window.__cutoutPath=" + cutoutPathJson + "}catch(e){}" +
                "try{window.dispatchEvent(new Event('bridge-insets'))}catch(e){}", null);
    }

    /** 挖孔精确 Path 拍平成多边形：返回 JSON「轮廓数组」，每轮廓是点数组、每点 = [cssX, cssY]。
        失败/空返回 null。搬自 cutout-detector（PathMeasure + getPosTan 采样）。 */
    private String flattenCutout(android.graphics.Path path, float d) {
        try {
            StringBuilder sb = new StringBuilder("[");
            android.graphics.PathMeasure pm = new android.graphics.PathMeasure(path, false);
            boolean firstContour = true;
            float[] pos = new float[2];
            do {
                float len = pm.getLength();
                if (len <= 0) continue;
                int n = Math.max(24, Math.min(220, Math.round(len / 4f)));
                if (!firstContour) sb.append(",");
                firstContour = false;
                sb.append("[");
                for (int i = 0; i <= n; i++) {
                    if (pm.getPosTan(len * i / n, pos, null)) {
                        if (i > 0) sb.append(",");
                        sb.append("[").append(Math.round(pos[0] / d * 100) / 100.0)
                          .append(",").append(Math.round(pos[1] / d * 100) / 100.0).append("]");
                    }
                }
                sb.append("]");
            } while (pm.nextContour());
            sb.append("]");
            return sb.length() > 2 ? sb.toString() : null;
        } catch (Exception e) { return null; }
    }

    // 自愈：重装/更新 apk 或进程被杀后，常驻服务被系统杀掉，但开关存档（phoneControlOn/floatShellOn）仍是「开」，
    // 而 isXxxRunning() 读存档→前端以为还在跑、不再启动它 → 实际没在轮询=「连不上」。冷启动时（Activity 此刻在前台、
    // FGS 启动判定最稳）按存档把"该开却没在跑"的常驻服务重新拉起。
    private void reviveServices() {
        try {
            android.content.SharedPreferences bp = getSharedPreferences("bridge", MODE_PRIVATE);
            if (bp.getBoolean("phoneControlOn", false) && !PhoneControlService.RUNNING) {
                Intent i = new Intent(this, PhoneControlService.class);
                if (Build.VERSION.SDK_INT >= 26) startForegroundService(i); else startService(i);
            }
            MsgNotify.Prefs np = MsgNotify.prefs(this);
            if (np.on && np.keepAlive) {
                Intent i = new Intent(this, AgentService.class);
                if (Build.VERSION.SDK_INT >= 26) startForegroundService(i); else startService(i);
            }
            if (bp.getBoolean("floatShellOn", false) && !FloatingShellService.RUNNING
                    && (Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(this))) {
                Intent i = new Intent(this, FloatingShellService.class);
                if (Build.VERSION.SDK_INT >= 26) startForegroundService(i); else startService(i);
            }
        } catch (Exception ignored) {}
    }

    /** 本 Activity 的两个通知通道（每次都 create：已存在时系统只更新名称/说明，用户改过的通知设置不动）。
        onCreate 调一次；界面语言切换时再调一次，让系统设置里的通道名跟着换。 */
    private void createMainChannels() {
        if (Build.VERSION.SDK_INT < 26) return;
        try {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            NotificationChannel ch = new NotificationChannel("bridge_done", L.t(this, "任务完成", "Completed tasks"), NotificationManager.IMPORTANCE_DEFAULT);
            ch.setDescription(L.t(this, "Claude 任务跑完时提醒（app 在后台才会发）", "Alerts when a Claude task finishes (only while the app is in the background)"));
            nm.createNotificationChannel(ch);
            // agent 进度快照通道：静默、低优先级（常驻显示「处理中/回复中」，不响铃不顶屏）。
            NotificationChannel ach = new NotificationChannel("bridge_agent", L.t(this, "Agent 进度", "Agent progress"), NotificationManager.IMPORTANCE_LOW);
            ach.setDescription(L.t(this, "显示 Claude 正在处理的实时状态", "Shows what Claude is working on in real time"));
            ach.setShowBadge(false);
            nm.createNotificationChannel(ach);
        } catch (Exception ignored) {}
        MsgNotify.ensureChannel(this, true);   // 会话消息（每个会话一条）
    }

    /** 点会话消息通知进来：交给网页打开那个会话（页面还没起好就先记下，网页起来后经 takeOpenSession 取）。 */
    private void handleOpenSession(Intent it) {
        if (it == null) return;
        String sid = it.getStringExtra(MsgNotify.EXTRA_SESSION);
        if (sid == null || sid.isEmpty()) return;
        it.removeExtra(MsgNotify.EXTRA_SESSION);
        MsgNotify.clear(this, sid);
        pendingOpenSession = sid;
        if (web == null) return;
        String js = "(function(){try{if(window.__bridgeOpenSession){window.__bridgeOpenSession(" + org.json.JSONObject.quote(sid) + ");return '1'}}catch(e){}return '0'})()";
        web.post(() -> web.evaluateJavascript(js, v -> { if ("\"1\"".equals(v)) pendingOpenSession = null; }));
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleOpenSession(intent);
        handlePluginHostIntent(intent);   // 只记下，onResume 再派发（onNewIntent 之后系统必定接着 onResume）
        // 有新的事把主界面叫起来（点通知、插件页又交来一条）：之前攒着的「回来就切回插件页」「清扫完再开插件页」作废，
        // 别一回来就被插件页盖住（清扫本身看不见，照做）
        plugResumeWanted = false;
        plugOpenAfterSweep = false;
    }

    /** 插件页交过来的中转请求，收进 pendingPluginHost 前先洗一遍：MainActivity 是 exported 的（桌面图标入口），
        别的应用也能带着 ACTION_PLUGIN_HOST 发显式 intent 过来，所以只认三个字段、各自过格式，再重新拼一份交给网页。 */
    static String cleanPluginHost(String json) {
        if (json == null || json.length() > 1024) return null;
        try {
            org.json.JSONObject o = new org.json.JSONObject(json);
            String req = o.optString("req", ""), kind = o.optString("kind", ""), plugin = o.optString("plugin", "");
            if (!req.matches("[A-Za-z0-9_-]{16,64}")) return null;
            if (!"nav".equals(kind) && !"pick".equals(kind)) return null;
            if (!plugin.matches("[a-z][a-z0-9-]{0,47}")) return null;
            return new org.json.JSONObject().put("req", req).put("kind", kind).put("plugin", plugin).toString();
        } catch (Exception e) { return null; }
    }

    /** nav / pick 两类交接（插件页以 REORDER_TO_FRONT 把主界面提上来）与外来的同名 intent。
        两类走同一条 intent，去重（hostInFlight、网页按 req）与 onResume 派发时机一样。 */
    private void handlePluginHostIntent(Intent it) {
        if (it == null || !ACTION_PLUGIN_HOST.equals(it.getAction())) return;
        String c;
        try { c = cleanPluginHost(it.getStringExtra(EXTRA_PLUGIN_HOST)); } catch (Exception e) { c = null; }   // 伪造的 extras 可能解包就抛
        try { it.removeExtra(EXTRA_PLUGIN_HOST); } catch (Exception ignored) {}
        if (c == null) return;
        synchronized (PLUGIN_HOST_LOCK) { pendingPluginHost = c; }
    }

    /** onResume 末尾：把记下的中转请求交给网页。网页接住（返回 '1'）才清；没接住（冷启动页面还没起好）就留给 takePluginHost。 */
    private void deliverPluginHost() {
        final String j = pendingPluginHost;
        if (j == null || web == null || j.equals(hostInFlight)) return;
        hostInFlight = j;
        // j 是 cleanPluginHost 重新拼出来的 JSON，三个字段都限死了字符集，可以直接当对象字面量嵌进去
        String js = "(function(){try{if(window.__bridgePluginHost){window.__bridgePluginHost(" + j + ");return '1'}}catch(e){}return '0'})()";
        web.evaluateJavascript(js, v -> {
            if (j.equals(hostInFlight)) hostInFlight = null;
            // 只清自己派的那条：派发途中插件页又交来一条新的，别把新的顺手清掉
            if ("\"1\"".equals(v)) {
                synchronized (PLUGIN_HOST_LOCK) { if (j.equals(pendingPluginHost)) pendingPluginHost = null; }
            }
        });
    }

    /** PluginPageActivity 关掉时调（UI 线程；它自己 finish 时当场调一次，系统替它收尾的在 onDestroy 再调一次）：
        只认当前记录那一页的编号，晚到的旧实例不算数。要在 finish 当场清：onDestroy 比主界面 onResume 晚到，
        中间若有一条待切回，会把用户刚按返回关掉的页面按记录又建出来。 */
    static void pluginPageClosed(long seq) {
        if (seq != 0 && seq == plugSeq) { plugUrl = null; plugResumeWanted = false; }
    }

    /** PluginPageActivity.onCreate 报到（UI 线程）：正常打开时与 openPluginPage 记的是同一份；进程被杀、系统恢复回插件页时靠它补上记录。
        插件页同时只留一个、新建的总是当前那页，所以直接覆盖。 */
    static void pluginPageOpened(String url, String title, boolean dark, long seq) {
        if (url == null || seq == 0) return;
        plugUrl = url; plugTitle = title == null ? "" : title; plugDark = dark; plugSeq = seq;
    }

    /** 系统重建一条插件页记录（PluginPageActivity.onCreate 且有存档）时问：它还是不是当前那页。被关掉（plugUrl 已清）或
        被新开的页顶替（编号对不上）的就别再建出来，否则主界面一退出，早关掉的页面又冒出来。新进程里什么都还没记（plugSeq 为 0）
        说明是进程被杀后系统在恢复用户离开时的样子，放行。UI 线程调。 */
    static boolean pluginPageWanted(long seq) {
        return seq == 0 || plugSeq == 0 || (plugUrl != null && seq == plugSeq);
    }

    /** 插件页自己回到了前台（用户从最近任务切回来等）：待切回的那条作废。 */
    static void pluginPageShown() { plugResumeWanted = false; }

    /** 把记下的插件页切回前台：还在栈里就 REORDER_TO_FRONT 提上来（onNewIntent 只换 intent、不重载，页面接着在 _bridge/host/wait 上等）；
        实例已经没了就按记录重建一个。插件页从右边推进来、主界面往左退一小段，与 openPluginPage 同一套转场。 */
    private void bringPluginPage() { launchPluginPage(true); }

    /** 按当前记录开插件页。reorder：切回（REORDER_TO_FRONT，复用栈里那条）；否则新开一页（openPluginPage）。 */
    private void launchPluginPage(boolean reorder) {
        if (plugUrl == null) return;
        try {
            Intent it = new Intent(this, PluginPageActivity.class)
                    .putExtra(PluginPageActivity.EXTRA_URL, plugUrl)
                    .putExtra(PluginPageActivity.EXTRA_TITLE, plugTitle == null ? "" : plugTitle)
                    .putExtra(PluginPageActivity.EXTRA_DARK, plugDark)
                    .putExtra(PluginPageActivity.EXTRA_SEQ, plugSeq);
            if (reorder) it.addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT);
            startActivity(it);
            // 插件页从右边推进来、主界面往左退一小段（曲线与前端设置页的推入同一条），不用系统默认的淡入缩放
            overridePendingTransition(R.anim.plugin_enter, R.anim.plugin_under_out);
        } catch (Exception ignored) {}
    }

    /** 清扫死记录、清扫完再开插件页（UI 线程，主界面在前台时调：openPluginPage / closePluginPage 当场，或 onResume）。
        发出了 startActivity 就返回 true，这一轮到此为止，清扫完的那次 onResume 再接着走。 */
    private boolean runPluginSweep() {
        if (plugSweepWanted) {
            plugSweepWanted = false;   // 只扫一次：万一没扫掉也不在 onResume 里来回弹，下面照常开页
            if (PluginPageActivity.sweepDeadRecord(this)) return true;
        }
        if (plugOpenAfterSweep) {
            plugOpenAfterSweep = false;
            if (plugUrl != null) { launchPluginPage(false); return true; }
        }
        return false;
    }

    /** 关掉插件页（AndroidStore.closePluginPage，以及点小窗按钮时 PluginPip 先关它）。UI 线程调。 */
    private void closePluginPageNow() {
        plugUrl = null;
        plugResumeWanted = false;
        plugOpenAfterSweep = false;
        // 实例被回收、只剩记录压在栈里的，closeLive 摸不着：清扫掉（主界面不在前台就等 onResume）
        if (!PluginPageActivity.closeLive() && PluginPageActivity.hasDeadRecord()) {
            plugSweepWanted = true;
            if (inForeground) runPluginSweep();
        }
        syncPipAuto();
    }

    /** 界面语言变了（NativeStore.setLang）：把已经显示出来的原生文案换成新语言——
        通知通道名、手机操控 / 悬浮胶囊的常驻通知。其余（进度通知、胶囊文字、输入法状态条、Toast）下次显示时自然就是新语言。 */
    private void refreshNativeLang() {
        createMainChannels();
        PhoneControlService.ensureChannel(this, true);
        FloatingShellService.ensureChannel(this, true);
        PhoneControlService.refreshNotification(this);
        FloatingShellService.refreshNotification(this);
    }

    /** 撤掉系统启动画面。网页首帧和它是同一个画面，原地撤就行；短淡出只为万一某些系统改过启动图标的排版、两边差一点时不跳 */
    private boolean pagePainted = false;
    /** 网页里画好了不等于屏幕上有了：WebView 要再合成一帧才真把它显示出来（慢机上能差出三百毫秒），这时撤启动画面
        会露一下空的暖墨底。等 WebView 报「这一刻的页面可以画了」，再隔两帧撤 */
    private void releaseSplashWhenDrawn() {
        if (web == null) { dropSplash(); return; }
        try {
            web.postVisualStateCallback(1, new WebView.VisualStateCallback() {
                @Override public void onComplete(long id) { web.postOnAnimation(() -> web.postOnAnimation(MainActivity.this::dropSplash)); }
            });
        } catch (Exception e) { dropSplash(); }
    }

    private void dropSplash() {
        runOnUiThread(() -> {
            final android.window.SplashScreenView v = splashView;
            if (v == null) return;
            splashView = null;
            try { v.animate().alpha(0f).setDuration(60).withEndAction(v::remove).start(); }
            catch (Exception e) { try { v.remove(); } catch (Exception ignored) {} }
        });
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // 全进程崩溃上报：任何未捕获异常把堆栈 POST 回 PC 记日志（无 adb 也能远程定位手机端崩溃）。
        PhoneControlService.installCrashReporter(this);

        if (Build.VERSION.SDK_INT >= 31) {
            getSplashScreen().setOnExitAnimationListener(v -> {
                splashView = v;
                // 网页多半已经按估算的大小画好了首帧（它问得比启动画面交过来早）；量出来不一样（改过启动画面排版的系统）就让它改
                try {
                    View icon = v.getIconView();
                    if (icon != null && icon.getWidth() > 0) {
                        float u = splashUnitFor(icon.getWidth() / getResources().getDisplayMetrics().density);
                        if (splashUnitSent > 0 && Math.abs(u - splashUnitSent) > splashUnitSent * 0.01f && web != null)
                            web.evaluateJavascript("window.__bootMarkFix&&window.__bootMarkFix(" + u + ")", null);
                        splashUnitSent = u;
                    }
                } catch (Exception ignored) {}
                if (pagePainted) releaseSplashWhenDrawn();   // 网页比启动画面交过来还早就画好了
                v.postDelayed(this::dropSplash, 2500);   // 网页一直没报首帧也不许一直挡着
            });
        }

        web = new WebView(this);
        web.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        // WebView 默认白底：不设的话冷启动在「系统启动窗」和「页面首帧」之间会插一帧白。与 @color/bridge_boot 同值。
        web.setBackgroundColor(0xFF0F0E0C);
        setContentView(web);

        WebSettings s = web.getSettings();
        // UA 末尾挂这台手机的身份：PC 据此知道「这轮对话是从哪台手机发起的」，同账号多台手机都开着
        // 手机操控时默认操作发起的那台（见 DeviceIdentity）。追加在末尾，不影响 "; wv)" 的手机端判定。
        try { s.setUserAgentString(s.getUserAgentString() + " BridgeDevice/" + DeviceIdentity.id(this)); } catch (Exception ignored) {}
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);        // localStorage：token / 服务器地址 / 主题设置都在这
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(true);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        // 离线壳页面是 https 源（appassets），要能 fetch 局域网 http://<ip>:8787 的 API。
        // 那属于「混合内容」，COMPATIBILITY 模式仍会拦 fetch/XHR，故放开（内部 app，可接受）。
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        // 离屏预栅格化：把当前可视区【之外】的一圈内容提前光栅化，滚动时不必现画。
        // 代价是多占一块显存——本壳全程只有这一个 WebView，换长列表/聊天滚动更跟手，值。
        s.setOffscreenPreRaster(true);
        // 关掉 Safe Browsing：页面是 apk 内置的本地资源（appassets）+ 自己 PC 的 API，
        // 没有可疑外链要查；开着会在启动期做一次 GMS 初始化，纯白费。
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) s.setSafeBrowsingEnabled(false);

        // Persist cookies（账号会话可能用 bridge_user cookie；admin 走 localStorage token）。
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true);

        lanProxy = new LanProxy(getSharedPreferences("bridge", MODE_PRIVATE));
        web.setWebViewClient(new WebViewClient() {
            // 本地源 appassets → assets/www/ 里读文件；其余（/api 到 PC、外链）返回 null 照常走网络。
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest req) {
                Uri uri = req.getUrl();
                if (uri == null || !APP_HOST.equals(uri.getHost())) return null;
                // 本地工作空间文件原生流式（带 Range）：B6 让本地大视频/PDF/office 不走整段 base64。
                if ("/__localfile".equals(uri.getPath())) return serveLocalFile(req, uri);
                // 局域网媒体代理：<img>/<video> 直连 http 局域网会被当混合内容拦掉，经这里转成同源 https（见 LanProxy）。
                if (LanProxy.matches(uri)) return lanProxy.serve(req, uri);
                // Antigravity 原生语音输入 WAV 临时流式读取（零拷贝传回前端 Blob）。
                if ("/__localvoice".equals(uri.getPath())) return voiceRec != null ? voiceRec.serve(uri.getQueryParameter("id")) : notFoundResp();
                String path = uri.getPath();
                if (path == null || path.equals("/")) path = "/app/index.html";
                if (path.endsWith("/")) path += "index.html";
                String assetPath = "www" + path;   // 如 www/app/index.html
                try {
                    InputStream is = getAssets().open(assetPath);
                    WebResourceResponse resp = new WebResourceResponse(mimeOf(path), null, is);
                    // CSP：禁止本地页框入任何外源内容（frame/object）。addJavascriptInterface 把原生桥注入到
                    // 所有帧且不分源——一旦有恶意 iframe 就能拿到设备文件读写/装 APK 的桥。用 frame-src 'self'
                    // 在浏览器层堵死外源框入；只限帧/对象，不碰 fetch/脚本/图片，故不影响 /api 跨源请求。
                    String mt = mimeOf(path);
                    if (mt != null && mt.startsWith("text/html")) {
                        java.util.Map<String, String> h = new java.util.HashMap<>();
                        String fr = "'self'" + htmlSiteFrameSources();
                        h.put("Content-Security-Policy", "frame-src " + fr + "; child-src " + fr + "; object-src 'none'");
                        resp.setResponseHeaders(h);
                    }
                    return resp;
                } catch (IOException e) {
                    return new WebResourceResponse("text/plain", "utf-8",
                            new ByteArrayInputStream(("asset not found: " + assetPath).getBytes()));
                }
            }

            // 站内（appassets）导航留在 WebView；其他 http(s) 是外链 —— 交给系统浏览器，
            // 别让 WebView 导航走、把本地 app 顶掉。/api 是 fetch，不经过这里。
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                Uri u = req.getUrl();
                if (APP_HOST.equals(u.getHost())) {
                    // HTML 预览经局域网代理挂在 app 源下（/__lan/api/hv/…）：页里 target=_blank / window.open 的链接，
                    // WebView 没开多窗口、会在主框架里打开，把整个 app 顶掉——换回真实地址交给系统浏览器。
                    if (req.isForMainFrame() && LanProxy.matches(u)) {
                        String out = lanProxy.outsideUrl(u);
                        if (out != null) { try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(out))); } catch (Exception ignored) {} }
                        return true;
                    }
                    return false;
                }
                if (isBridgeApiUrl(u)) {
                    // HTML 预览的站点挂载是网页、不是下载：「在浏览器中打开」和页里 target=_blank 的链接交给系统浏览器；
                    // iframe 里页面之间的跳转留在 iframe 里
                    if (u.getPath().startsWith(LanProxy.SITE_PATH)) {
                        if (!req.isForMainFrame()) return false;
                        try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) {}
                        return true;
                    }
                    // 兜底：指向自己电脑 /api/ 的链接（某处还是 <a download> 跨源点出来的下载）走内置下载器，
                    // 别再把鉴权链接丢给系统浏览器。正常路径前端直接调 BridgeDownload.start，到不了这里。
                    startNativeDownload(u.toString(), null, null, null);
                    return true;
                }
                try { startActivity(new Intent(Intent.ACTION_VIEW, req.getUrl())); } catch (Exception ignored) {}
                return true;
            }

            // 页面（重）加载后补注一次 inset——insets 回调可能早于文档就绪，注早了会丢。
            @Override
            public void onPageFinished(WebView v, String url) { injectInsets(); }

            // 页面开始（重）载入：旧页面的播放器已经没了，它开的「屏幕常亮」和「按 Home 自动进小窗」
            // 只靠前端 set(false) 撤销——页面重载 / 崩溃重开时撤不掉，这里原生侧兜底清掉
            @Override
            public void onPageStarted(WebView v, String url, Bitmap favicon) {
                getWindow().clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                if (pipAuto) {
                    pipAuto = false;
                    if (Build.VERSION.SDK_INT >= 31) { try { setPictureInPictureParams(pipParams()); } catch (Exception ignored) {} }
                }
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            // 没写 poster 的 <video> 起播前，WebView 会画系统默认海报：灰底 + 黑色播放圈（48dp 图标按 object-fit 撑满整个画面），
            // 看起来像坏了。换成透明的，露出页面自己的底（播放器是黑底）
            @Override
            public Bitmap getDefaultVideoPoster() {
                return Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888);   // 新建的 ARGB_8888 全是 0 = 全透明
            }

            // 「扫一扫」相机（RESOURCE_VIDEO_CAPTURE）与 Antigravity 原生语音输入麦克风（RESOURCE_AUDIO_CAPTURE）：
            // 前端 getUserMedia → WebView 在这问宿主要不要给。只给本地 appassets 源，其它资源一律拒。
            // 系统级运行时权限没拿到时先挂起请求、弹系统授权框，结果在 onRequestPermissionsResult 里兑现。
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                boolean wantsCam = false;
                boolean wantsMic = false;
                for (String r : request.getResources()) {
                    if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(r)) wantsCam = true;
                    else if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) wantsMic = true;
                }
                Uri origin = request.getOrigin();
                if ((!wantsCam && !wantsMic) || origin == null || !APP_HOST.equals(origin.getHost())) {
                    request.deny();
                    return;
                }
                if (wantsMic && !wantsCam) {
                    if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                        request.grant(new String[]{ PermissionRequest.RESOURCE_AUDIO_CAPTURE });
                        return;
                    }
                    if (pendingAudioRequest != null) { try { pendingAudioRequest.deny(); } catch (Exception ignored) {} }
                    pendingAudioRequest = request;
                    requestPermissions(new String[]{ android.Manifest.permission.RECORD_AUDIO }, AUDIO_PERM);
                    return;
                }
                if (checkSelfPermission(android.Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    if (wantsMic && checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                        request.grant(new String[]{ PermissionRequest.RESOURCE_VIDEO_CAPTURE, PermissionRequest.RESOURCE_AUDIO_CAPTURE });
                    } else {
                        request.grant(new String[]{ PermissionRequest.RESOURCE_VIDEO_CAPTURE });
                    }
                    return;
                }
                if (pendingCameraRequest != null) { try { pendingCameraRequest.deny(); } catch (Exception ignored) {} }
                pendingCameraRequest = request;
                requestPermissions(new String[]{ android.Manifest.permission.CAMERA }, CAMERA_PERM);
            }
            @Override
            public void onPermissionRequestCanceled(PermissionRequest request) {
                if (pendingCameraRequest == request) pendingCameraRequest = null;
                if (pendingAudioRequest == request) pendingAudioRequest = null;
            }

            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (fileCallback != null) { fileCallback.onReceiveValue(null); }
                fileCallback = cb;
                boolean multi = params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;
                // accept 只有图片/视频（前端 Claude「Add photos & videos」、agy「照片」）→ 系统照片选择器：相册网格按时间倒序，不用翻目录。
                String media = pickerMediaType(params.getAcceptTypes());
                if (media != null && photoPickerAvailable()) {
                    try {
                        Intent pi = new Intent(MediaStore.ACTION_PICK_IMAGES);
                        if (!media.isEmpty()) pi.setType(media);   // 不设类型 = 照片和视频混排都列
                        if (multi) pi.putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, MediaStore.getPickImagesMaxLimit());
                        fileChooserPhotos = true;
                        startActivityForResult(pi, FILE_CHOOSER);
                        return true;
                    } catch (Exception ignored) {}   // 个别 ROM 没有照片选择器 → 退回下面的文档选择器
                }
                fileChooserPhotos = false;
                Intent intent;
                try { intent = params.createIntent(); }
                catch (Exception e) { intent = new Intent(Intent.ACTION_GET_CONTENT).setType("*/*"); }
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                if (Build.VERSION.SDK_INT >= 26) {
                    String dir = getSharedPreferences("bridge", MODE_PRIVATE).getString(PICK_DIR_PREF, null);
                    // 还没选过：先落在「下载」，之后跟着上次选文件的位置走。
                    Uri initial = dir != null ? Uri.parse(dir) : DocumentsContract.buildDocumentUri(EXT_STORAGE_AUTH, "primary:Download");
                    intent.putExtra(DocumentsContract.EXTRA_INITIAL_URI, initial);
                }
                try {
                    startActivityForResult(Intent.createChooser(intent, L.t(MainActivity.this, "选择文件", "Choose a file")), FILE_CHOOSER);
                } catch (Exception e) {
                    fileCallback = null;
                    Toast.makeText(MainActivity.this, L.t(MainActivity.this, "打不开文件选择器", "Couldn’t open the file picker"), Toast.LENGTH_SHORT).show();
                    return false;
                }
                return true;
            }
        });

        // WebView 自己判定为下载的导航（同源 <a download> / Content-Disposition: attachment）也交给内置下载器
        // （DownloadService：app 自己下到 Download/，进度进工作空间「传输」面板）。blob:/data: 原生取不到，只能提示。
        web.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) -> {
            String scheme = Uri.parse(url).getScheme();
            if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
                Toast.makeText(MainActivity.this, L.t(MainActivity.this, "无法下载这个链接", "Can’t download this link"), Toast.LENGTH_SHORT).show();
                return;
            }
            // 文件名优先用前端拼的 ?name=（精确、含中文）；缺失再从 URL/Content-Disposition 猜。
            String name = Uri.parse(url).getQueryParameter("name");
            if (name == null || name.isEmpty()) name = URLUtil.guessFileName(url, contentDisposition, mimetype);
            startNativeDownload(url, name, userAgent, null);
        });

        // 原生持久化：token / 服务器地址存 SharedPreferences（进程被杀也不丢），
        // 前端 store.js 优先读它，绕开 WebView localStorage 在某些 ROM 上被清的问题。
        store = new NativeStore(getSharedPreferences("bridge", MODE_PRIVATE));
        web.addJavascriptInterface(store, "AndroidStore");

        // 工作区协同：整窗截屏桥（agent 的 workspace.screenshot 手机端路径）。PixelCopy 走
        // 窗口合成像素（硬件加速 WebView 照样截得到），异步回 JS：__bridgeShotDone(token, dataUrl|null)。
        web.addJavascriptInterface(new BridgeShot(), "BridgeShot");

        // 内置下载器：前端 window.BridgeDownload.start/list/cancel/forget/open（见 web/src/lib/downloads.svelte.js）。
        // 任务开始/结束时原生踢一下前端立刻刷新（弱引用：Activity 销毁后不拖住它）。
        web.addJavascriptInterface(new BridgeDownload(), "BridgeDownload");
        DownloadService.onChange = new java.lang.ref.WeakReference<>(dlKick);
        // 内置上传器：前端 window.BridgeUpload.pick/list/cancel/retry/forget（见 web/src/lib/uploads.svelte.js）。
        web.addJavascriptInterface(new BridgeUpload(), "BridgeUpload");
        // 「扫一扫」原生相机：网页相机拿不到超广角 / 长焦（WebView 不给变焦能力），这里直接开 Camera2，见 ScanCamera
        scanCam = new ScanCamera(this, web);
        web.addJavascriptInterface(new BridgeScan(), "BridgeScan");
        // Antigravity 原生语音输入：直接走 AudioRecord 录 16kHz PCM WAV，规避 WebView AudioManagerAndroid 误报 NotReadableError
        voiceRec = new VoiceRecorder(this, web);
        web.addJavascriptInterface(new BridgeVoice(), "BridgeVoice");
        UploadService.onChange = new java.lang.ref.WeakReference<>(upKick);

        // 恢复已授权的本地工作空间根列表（持久 URI 权限在 onActivityResult 里 take 过，重启仍有效）；
        // 首次会把旧的单根存档（localTree / fileMode=all）迁移进新列表。
        loadLocalRoots(getSharedPreferences("bridge", MODE_PRIVATE));

        // 让内容延伸进摄像头挖孔区域（含竖屏顶部）——否则 MIUI 等 ROM 会把页面避开挖孔，
        // DisplayCutout 读不到、助手球「从挖孔长出」的定位失准（退回屏幕居中）。API 28+。
        if (Build.VERSION.SDK_INT >= 28) {
            android.view.WindowManager.LayoutParams lp = getWindow().getAttributes();
            lp.layoutInDisplayCutoutMode = android.view.WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS;
            getWindow().setAttributes(lp);
        }

        // —— edge-to-edge 沉浸式：内容延伸到状态栏/导航栏底下，系统栏透明悬浮 ——
        // 前端安全边距靠 insets 注入（--sat/--sab），WebView 的 CSS env() 在安卓上不可靠。
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            getWindow().setStatusBarColor(Color.TRANSPARENT);
            getWindow().setNavigationBarColor(Color.TRANSPARENT);
            getWindow().setNavigationBarContrastEnforced(false);  // 去掉系统强加的导航条半透明底
            web.setOnApplyWindowInsetsListener((v, insets) -> {
                android.graphics.Insets sys = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                int ime = insets.getInsets(WindowInsets.Type.ime()).bottom;
                float d = getResources().getDisplayMetrics().density;
                cssInsetTop = Math.round(sys.top / d);
                // 摄像头挖孔矩形（取最靠顶部的那个）→ CSS px，供助手球「从挖孔长出」+ 顶部纯黑盖孔
                try {
                    android.view.DisplayCutout dc = insets.getDisplayCutout();
                    if (dc != null && dc.getBoundingRects() != null && !dc.getBoundingRects().isEmpty()) {
                        android.graphics.Rect rc = dc.getBoundingRects().get(0);
                        for (android.graphics.Rect r : dc.getBoundingRects()) if (r.top < rc.top) rc = r;
                        cutoutX = Math.round(rc.left / d); cutoutY = Math.round(rc.top / d);
                        cutoutW = Math.round(rc.width() / d); cutoutH = Math.round(rc.height() / d);
                        // 悬浮外壳（Phase E）原生层用 raw px 挖孔几何（FloatingShellService 还原真圆并贴合胶囊）：存 SharedPreferences。
                        // 只在【竖屏】存——横屏时本回调同样触发，挖孔矩形是横屏坐标（孔在屏幕侧边），存进去会污染缓存，
                        // 悬浮胶囊下次冷启就按横屏坐标画（整体错位，S26 Ultra 等「没找准挖孔」的元凶之一）。
                        // 同时记录采集时的窗口尺寸：三星「屏幕分辨率」FHD+↔QHD+ 切换后 raw px 整体过期，
                        // FloatingShellService 读缓存时按尺寸等比换算或判废。
                        if (getResources().getConfiguration().orientation == android.content.res.Configuration.ORIENTATION_PORTRAIT) {
                            android.graphics.Rect wb = getWindowManager().getCurrentWindowMetrics().getBounds();
                            getSharedPreferences("bridge", MODE_PRIVATE).edit()
                                    .putInt("cutout_px_x", rc.left).putInt("cutout_px_y", rc.top)
                                    .putInt("cutout_px_w", rc.width()).putInt("cutout_px_h", rc.height())
                                    .putInt("cutout_px_sw", wb.width()).putInt("cutout_px_sh", wb.height()).apply();
                        }
                        // 精确轮廓（API31+ getCutoutPath → 拍平成 CSS px 多边形），做真灵动岛贴合
                        cutoutPathJson = "null";
                        if (Build.VERSION.SDK_INT >= 31) {
                            android.graphics.Path p = dc.getCutoutPath();
                            if (p != null) { String fp = flattenCutout(p, d); if (fp != null) cutoutPathJson = fp; }
                        }
                    } else { cutoutW = -1; cutoutPathJson = "null"; }
                } catch (Exception e) { cutoutW = -1; cutoutPathJson = "null"; }
                // 键盘弹出：用 bottomMargin 收缩 WebView（30+ 下 manifest 的 adjustResize
                // 不再自动生效）。注意不能用 setPadding——WebView 做网页布局时忽略自身
                // padding，网页 viewport 不缩、钉底输入条仍被键盘盖住（实机踩坑）。
                // margin 由父布局处理，真正改变 WebView 测量尺寸 → 网页 innerHeight 收缩。
                FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) v.getLayoutParams();
                int want = ime > 0 ? ime : 0;
                if (lp.bottomMargin != want) { lp.bottomMargin = want; v.setLayoutParams(lp); }
                cssInsetBottom = ime > 0 ? 0 : Math.round(sys.bottom / d);
                injectInsets();
                return insets;
            });
        }
        // API <30 不做 edge-to-edge（LAYOUT_FULLSCREEN 与 adjustResize 的键盘缩排
        // 是经典冲突，Bug 5497）——旧设备保持原状，inset 注入保持 0，前端布局不变。

        // 任务完成通知：建 channel（API 26+），Android 13+ 请求一次运行时授权。
        createMainChannels();
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{ android.Manifest.permission.POST_NOTIFICATIONS }, 1002);
        }

        web.loadUrl(INDEX_URL);
        handleOpenSession(getIntent());   // 冷启动就是点会话消息通知进来的：页面起来后打开那个会话
        // 栈里已经没有主界面时，插件页的 nav / pick 交接会新建一个，intent 就是那条 ACTION_PLUGIN_HOST（记录还在、只是实例被回收的，
        // 系统重建后新 intent 走 onNewIntent）。系统恢复重建（savedInstanceState 非空）拿到的是当初那份 intent，
        // removeExtra 改不到系统存的那份，这时再收一遍就是把办过的请求重放，所以跳过。
        if (savedInstanceState == null) handlePluginHostIntent(getIntent());

        reviveServices();   // 自愈：重装/重启后把「存档=开但已被杀」的手机操控/悬浮外壳服务拉起
    }

    // assets 资源的 MIME —— .js / .wasm 给错会导致模块或 WebAssembly 加载失败。
    private static String mimeOf(String p) {
        p = p.toLowerCase();
        if (p.endsWith(".html") || p.endsWith(".htm")) return "text/html";
        if (p.endsWith(".js") || p.endsWith(".mjs")) return "text/javascript";
        if (p.endsWith(".css")) return "text/css";
        if (p.endsWith(".wasm")) return "application/wasm";
        if (p.endsWith(".json")) return "application/json";
        if (p.endsWith(".webmanifest")) return "application/manifest+json";
        if (p.endsWith(".svg")) return "image/svg+xml";
        if (p.endsWith(".png")) return "image/png";
        if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
        if (p.endsWith(".webp")) return "image/webp";
        if (p.endsWith(".gif")) return "image/gif";
        if (p.endsWith(".mp4")) return "video/mp4";
        if (p.endsWith(".webm")) return "video/webm";
        if (p.endsWith(".woff2")) return "font/woff2";
        if (p.endsWith(".woff")) return "font/woff";
        if (p.endsWith(".ttf")) return "font/ttf";
        if (p.endsWith(".ico")) return "image/x-icon";
        if (p.endsWith(".pdf")) return "application/pdf";
        if (p.endsWith(".mp3")) return "audio/mpeg";
        if (p.endsWith(".wav")) return "audio/wav";
        if (p.endsWith(".m4a")) return "audio/mp4";
        if (p.endsWith(".aac")) return "audio/aac";
        if (p.endsWith(".ogg") || p.endsWith(".oga") || p.endsWith(".opus")) return "audio/ogg";
        if (p.endsWith(".weba")) return "audio/webm";
        if (p.endsWith(".amr")) return "audio/amr";
        if (p.endsWith(".flac")) return "audio/flac";
        if (p.endsWith(".mov")) return "video/quicktime";
        if (p.endsWith(".m4v")) return "video/x-m4v";
        if (p.endsWith(".mkv")) return "video/x-matroska";
        if (p.endsWith(".3gp")) return "video/3gpp";
        if (p.endsWith(".avi")) return "video/x-msvideo";
        if (p.endsWith(".heic")) return "image/heic";
        if (p.endsWith(".heif")) return "image/heif";
        if (p.endsWith(".avif")) return "image/avif";
        if (p.endsWith(".bmp")) return "image/bmp";
        return "application/octet-stream";
    }

    // —— 本地工作空间文件原生流式（B6）——
    // 前端把本地文件指向 https://appassets.androidplatform.net/__localfile?rel=<相对路径>，
    // 这里解析到 SAF(openFileDescriptor) 或全盘(File) 的 fd，支持 Range（206）让 <video>/<audio>/PDF.js
    // 拖动、office 客户端 fetch 都正常，且不把整段读进 JS 内存（base64 大文件会爆）。
    private WebResourceResponse notFoundResp() {
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found",
                new java.util.HashMap<>(), new ByteArrayInputStream("not found".getBytes()));
    }
    private long[] parseRange(String h, long size) {
        try {
            String v = h.trim().toLowerCase();
            if (!v.startsWith("bytes=")) return null;
            v = v.substring(6);
            int dash = v.indexOf('-');
            if (dash < 0) return null;
            String a = v.substring(0, dash).trim(), b = v.substring(dash + 1).trim();
            long start, end;
            if (a.isEmpty()) { long n = Long.parseLong(b); start = Math.max(0, size - n); end = size - 1; }
            else { start = Long.parseLong(a); end = b.isEmpty() ? size - 1 : Long.parseLong(b); }
            if (end >= size) end = size - 1;
            if (start < 0) start = 0;
            if (start > end) return null;
            return new long[]{ start, end };
        } catch (Exception e) { return null; }
    }
    private String queryDocMime(Uri docUri) {
        Cursor c = null;
        try {
            c = getContentResolver().query(docUri, new String[]{ DocumentsContract.Document.COLUMN_MIME_TYPE }, null, null, null);
            if (c != null && c.moveToFirst()) return c.getString(0);
        } catch (Exception ignored) {} finally { if (c != null) c.close(); }
        return null;
    }
    private static String hdr(WebResourceRequest req, String name) {
        java.util.Map<String, String> h = req.getRequestHeaders();
        if (h == null) return null;
        String v = h.get(name);
        if (v != null) return v;
        for (java.util.Map.Entry<String, String> e : h.entrySet()) if (name.equalsIgnoreCase(e.getKey())) return e.getValue();
        return null;
    }
    private static String extOf(String name) { int d = name == null ? -1 : name.lastIndexOf('.'); return d >= 0 ? name.substring(d + 1).toLowerCase(java.util.Locale.ROOT) : ""; }
    private static String httpDate(long ms) {
        java.text.SimpleDateFormat f = new java.text.SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss 'GMT'", java.util.Locale.US);
        f.setTimeZone(java.util.TimeZone.getTimeZone("GMT"));
        return f.format(new java.util.Date(ms));
    }
    /**
     * 缓存头：内容由 size+mtime 唯一确定（URL 不带版本，靠 ETag 区分），一天内 Blink 内存缓存直接复用、不再发请求——
     * 查看器左右滑回来、列表滚回来都不重新解析/解码。mtime 拿不到就不让缓存。
     * If-None-Match 命中本该回 304，但 WebResourceResponse 只收 [100,299]∪[400,599] 的状态码（3xx 直接抛
     * IllegalArgumentException），拦截响应也不进 Chromium 的 HTTP 磁盘缓存——所以照样回 200 + 同一个 ETag，
     * 命中只记日志（logcat 能看出浏览器在复验）；衍生档这时也是直接读磁盘缓存文件，不重新生成。
     */
    private static void cacheHeaders(java.util.Map<String, String> h, LocalNode n, String tier) {
        if (n.mtime > 0 && n.size >= 0) {
            h.put("Cache-Control", "private, max-age=86400");
            h.put("ETag", "\"" + Long.toHexString(n.size) + "-" + Long.toHexString(n.mtime) + (tier == null ? "" : "-" + tier) + "\"");
            h.put("Last-Modified", httpDate(n.mtime));
        } else h.put("Cache-Control", "no-cache");
    }
    private static boolean revalidates(WebResourceRequest req, java.util.Map<String, String> h) {
        String inm = hdr(req, "If-None-Match"), et = h.get("ETag");
        return inm != null && et != null && inm.contains(et);
    }
    private WebResourceResponse serveLocalFile(WebResourceRequest req, Uri uri) {
        long t0 = SystemClock.uptimeMillis();
        try {
            String rel = uri.getQueryParameter("rel");
            if (rel == null || rel.isEmpty()) return notFoundResp();
            LocalNode n = localNode(rel);
            if (n == null) return notFoundResp();
            String ext = extOf(n.name);
            // &thumb=1|grid|preview|poster|max：衍生图（磁盘缓存）；失败 404，前端 onerror 兜底（绝不把原字节当缩略塞给 <img>）。
            String thumb = uri.getQueryParameter("thumb");
            if (thumb != null) {
                LocalMedia.Tier tr = LocalMedia.tier(thumb);
                WebResourceResponse r = tr == null ? null : serveLocalTier(req, n, ext, tr, null, t0);
                return r != null ? r : notFoundResp();
            }
            // &region=x,y,w,h&w=目标宽：原图区域块（显示方向坐标；放大超过 max 档分辨率时前端按可视区拼块），磁盘缓存同衍生档
            String region = uri.getQueryParameter("region");
            if (region != null) {
                WebResourceResponse r = LocalMedia.IMG_EXT.contains(ext) && !"gif".equals(ext)
                        ? serveLocalRegion(req, n, ext, region, uri.getQueryParameter("w"), t0) : null;
                return r != null ? r : notFoundResp();
            }
            String rangeH = hdr(req, "Range");
            // 原图请求一律回原字节——不按 Accept、不按像素数悄悄换成 max 档（「原图加载」开着就是真原图；
            // 要衍生档前端显式带 &thumb=，WebView 真解不了时前端自己退 max 档并明说）。
            // 唯一例外 HEIC/HEIF：WebView 解不了，<img> 要原图（&as=jpeg / &view=1，或 Accept: image/… 的位图加载——
            // 带 Range 的续传也算）→ 原生按原分辨率转 JPEG（full 档，不降采样）；内存不够解不出就 404，前端退 max 档并提示。
            // fetch() 读 EXIF 头（Accept */*）、下载、<video> 的 Range 都给原字节。
            if (LocalMedia.isHeif(ext)) {
                String accept = hdr(req, "Accept");
                boolean imgAccept = accept != null && accept.startsWith("image/");
                boolean forImg = rangeH == null
                        ? imgAccept || "jpeg".equals(uri.getQueryParameter("as")) || "1".equals(uri.getQueryParameter("view"))
                        : imgAccept;
                if (forImg) {
                    WebResourceResponse r = serveLocalTier(req, n, ext, LocalMedia.T_FULL, "orig", t0);
                    return r != null ? r : notFoundResp();
                }
            }
            ParcelFileDescriptor pfd = n.file != null ? ParcelFileDescriptor.open(n.file, ParcelFileDescriptor.MODE_READ_ONLY)
                    : getContentResolver().openFileDescriptor(n.docUri, "r");
            if (pfd == null) return notFoundResp();
            long size = pfd.getStatSize();
            if (size >= 0) n.size = size;   // ETag 以实际打开的 fd 为准（元数据缓存可能晚 2s）
            java.io.FileInputStream fis = new java.io.FileInputStream(pfd.getFileDescriptor());
            java.util.Map<String, String> headers = new java.util.HashMap<>();
            headers.put("Accept-Ranges", "bytes");
            cacheHeaders(headers, n, null);
            if (LocalMedia.IMG_EXT.contains(ext)) headers.put("Vary", "Accept");
            boolean reval = revalidates(req, headers);
            long[] se = (rangeH != null && size > 0) ? parseRange(rangeH, size) : null;
            if (se != null) {
                long start = se[0], end = se[1], len = end - start + 1;
                try { fis.getChannel().position(start); } catch (Exception e) { long sk = start; while (sk > 0) { long s = fis.skip(sk); if (s <= 0) break; sk -= s; } }
                headers.put("Content-Range", "bytes " + start + "-" + end + "/" + size);
                headers.put("Content-Length", String.valueOf(len));
                Log.d(LocalMedia.TAG, "file 206 " + (SystemClock.uptimeMillis() - t0) + "ms " + start + "-" + end + "/" + size + " " + n.name);
                return new WebResourceResponse(n.mime, null, 206, "Partial Content", headers, new RangeStream(fis, pfd, len));
            }
            if (size > 0) headers.put("Content-Length", String.valueOf(size));
            Log.d(LocalMedia.TAG, "file 200" + (reval ? " (etag match)" : "") + " " + (SystemClock.uptimeMillis() - t0) + "ms " + size + "B " + n.name);
            return new WebResourceResponse(n.mime, null, 200, "OK", headers, new RangeStream(fis, pfd, size > 0 ? size : Long.MAX_VALUE));
        } catch (Exception e) { return notFoundResp(); }
    }
    // 限长流：读够 remaining 即 EOF；close 时连 fd 一起关（防泄漏）。
    private static class RangeStream extends InputStream {
        private final java.io.FileInputStream fis; private final ParcelFileDescriptor pfd; private long remaining;
        RangeStream(java.io.FileInputStream fis, ParcelFileDescriptor pfd, long remaining) { this.fis = fis; this.pfd = pfd; this.remaining = remaining; }
        @Override public int read() throws IOException { if (remaining <= 0) return -1; int b = fis.read(); if (b >= 0) remaining--; return b; }
        @Override public int read(byte[] b, int off, int len) throws IOException { if (remaining <= 0) return -1; int n = fis.read(b, off, (int) Math.min(len, remaining)); if (n > 0) remaining -= n; return n; }
        @Override public void close() throws IOException { try { fis.close(); } catch (Exception e) {} try { if (pfd != null) pfd.close(); } catch (Exception e) {} }
    }

    // —— 本地媒体衍生档（/__localfile&thumb=1|grid|preview|poster|max）——
    // 解码/取帧/磁盘缓存在 LocalMedia：SAF 列表档先试 getDocumentThumbnail（系统媒体缩略缓存），
    // 其余「采样解码 + 精确缩放 + EXIF 转正」或视频 0.2s 抽帧；原图本就不大于该档且 WebView 能解 → 原字节直出。
    private java.io.File thumbDir() { java.io.File d = new java.io.File(getCacheDir(), "localthumbs"); d.mkdirs(); return d; }
    /** 原图像素尺寸（未转正，只读文件头）；键含 size/mtime，文件变了自然失效。解不出 null。 */
    private int[] dimsOf(LocalNode n) {
        String k = n.key() + "|" + n.size + "|" + n.mtime;
        int[] d = dimsCache.get(k);
        if (d != null) return d[0] > 0 ? d : null;
        d = LocalMedia.bounds(n.src(getContentResolver()));
        dimsCache.put(k, d != null ? d : new int[]{ 0, 0 });
        return d;
    }
    /** 衍生档响应；null = 这类文件出不了图（调用方 404）。via="orig"：原图请求（HEIC 原分辨率转 JPEG，full 档）。 */
    private WebResourceResponse serveLocalTier(WebResourceRequest req, LocalNode n, String ext, LocalMedia.Tier tr, String via, long t0) {
        boolean isImg = LocalMedia.IMG_EXT.contains(ext), isVid = LocalMedia.VID_EXT.contains(ext);
        if (!isImg && !isVid) return null;
        if (isVid && tr.size <= 0) return null;
        try {
            LocalMedia.Src src = n.src(getContentResolver());
            java.util.Map<String, String> headers = new java.util.HashMap<>();
            cacheHeaders(headers, n, tr.id);
            boolean reval = revalidates(req, headers);
            if (isImg && LocalMedia.PASS_EXT.contains(ext) && !"orig".equals(via)) {
                int[] d = dimsOf(n);
                if (d != null && LocalMedia.scaleFor(tr, d[0], d[1]) >= 0.999) {
                    ParcelFileDescriptor pfd = src.pfd();
                    long size = pfd.getStatSize();
                    if (size > 0) headers.put("Content-Length", String.valueOf(size));
                    headers.put("X-Bridge-Tier", tr.id + "; passthrough");
                    logTier(tr, "pass", reval, t0, size, n.name);
                    return new WebResourceResponse(n.mime, null, 200, "OK", headers,
                            new RangeStream(new java.io.FileInputStream(pfd.getFileDescriptor()), pfd, size > 0 ? size : Long.MAX_VALUE));
                }
            }
            java.io.File dir = thumbDir();
            String key = LocalMedia.cacheKey(n.key(), n.size, n.mtime, tr.id);
            java.io.File out = LocalMedia.cached(dir, key);
            String how = "hit";
            if (out == null) {
                Object lk = LocalMedia.lockFor(key);
                try {
                    synchronized (lk) {
                        out = LocalMedia.cached(dir, key);
                        if (out == null) { out = renderTier(src, ext, isVid, tr, dir, key); how = "gen"; }
                    }
                } finally { LocalMedia.unlock(key, lk); }
            } else LocalMedia.touch(out);
            if (out == null) { logTier(tr, "fail", reval, t0, 0, n.name); return null; }
            headers.put("X-Bridge-Tier", tr.id);
            headers.put("Content-Length", String.valueOf(out.length()));
            if ("orig".equals(via) && LocalMedia.isHeif(ext)) headers.put("X-Bridge-Converted", ext);
            if (tr.size == 0) {   // max 档：原图比它大时标出原尺寸（前端 / 日志看得出这是缩过的）
                int[] d = dimsOf(n);
                if (d != null && (long) d[0] * d[1] > LocalMedia.SAFE_PIXELS) headers.put("X-Bridge-Downscaled", d[0] + "x" + d[1]);
            }
            logTier(tr, how, reval, t0, out.length(), n.name);
            return new WebResourceResponse(LocalMedia.mimeOfCached(out), null, 200, "OK", headers, new java.io.FileInputStream(out));
        } catch (Throwable e) { Log.w(LocalMedia.TAG, "tier " + tr.id + " failed: " + e); return null; }
    }
    /** 原图区域块响应（&region=x,y,w,h&w=目标宽，显示方向坐标）；null = 出不了（调用方 404，前端停在 max 档）。 */
    private WebResourceResponse serveLocalRegion(WebResourceRequest req, LocalNode n, String ext, String region, String wq, long t0) {
        String[] p = region.split(",");
        if (p.length != 4) return null;
        int x = LocalMedia.parseInt(p[0]), y = LocalMedia.parseInt(p[1]), w = LocalMedia.parseInt(p[2]), h = LocalMedia.parseInt(p[3]);
        if (x < 0 || y < 0 || w <= 0 || h <= 0 || h > w * 8L || w > h * 8L) return null;
        int tw = LocalMedia.parseInt(wq);
        if (tw <= 0 || tw > w) tw = w;
        if (tw > 2048) return null;   // 块输出宽上限（前端一块 512 设备像素）
        String id = "r" + x + "_" + y + "_" + w + "_" + h + "_" + tw;
        LocalMedia.Tier tr = new LocalMedia.Tier(id, tw, 85);
        try {
            LocalMedia.Src src = n.src(getContentResolver());
            java.util.Map<String, String> headers = new java.util.HashMap<>();
            cacheHeaders(headers, n, id);
            boolean reval = revalidates(req, headers);
            java.io.File dir = thumbDir();
            String key = LocalMedia.cacheKey(n.key(), n.size, n.mtime, id);
            java.io.File out = LocalMedia.cached(dir, key);
            String how = "hit";
            if (out == null) {
                Object lk = LocalMedia.lockFor(key);
                try {
                    synchronized (lk) {
                        out = LocalMedia.cached(dir, key);
                        if (out == null) {
                            how = "gen";
                            LocalMedia.DECODE.acquireUninterruptibly();
                            Bitmap bm = null;
                            try {
                                bm = LocalMedia.decodeRegion(src, ext, n.key() + "|" + n.size + "|" + n.mtime, x, y, w, h, tw);
                                if (bm != null) out = LocalMedia.write(bm, tr, dir, key);
                            } finally { LocalMedia.DECODE.release(); if (bm != null) bm.recycle(); }
                        }
                    }
                } finally { LocalMedia.unlock(key, lk); }
            } else LocalMedia.touch(out);
            if (out == null) { logTier(tr, "fail", reval, t0, 0, n.name); return null; }
            headers.put("X-Bridge-Tier", "region");
            headers.put("Content-Length", String.valueOf(out.length()));
            logTier(tr, how, reval, t0, out.length(), n.name);
            return new WebResourceResponse(LocalMedia.mimeOfCached(out), null, 200, "OK", headers, new java.io.FileInputStream(out));
        } catch (Throwable e) { Log.w(LocalMedia.TAG, "region " + region + " failed: " + e); return null; }
    }
    private java.io.File renderTier(LocalMedia.Src src, String ext, boolean isVid, LocalMedia.Tier tr, java.io.File dir, String key) throws Exception {
        java.util.concurrent.Semaphore sem = tr.size <= 0 ? LocalMedia.BIG : LocalMedia.DECODE;
        sem.acquireUninterruptibly();
        Bitmap bm = null;
        try {
            if (tr.isThumb()) bm = LocalMedia.sysThumb(src, tr.size);
            int[] dims = new int[2];
            if (bm == null) bm = isVid ? LocalMedia.videoFrame(src, tr.size, dims) : LocalMedia.decodeImage(src, ext, tr, dims);
            if (bm == null) return null;
            return LocalMedia.write(bm, tr, dir, key);
        } finally { sem.release(); if (bm != null) bm.recycle(); }
    }
    private static void logTier(LocalMedia.Tier tr, String how, boolean reval, long t0, long bytes, String name) {
        Log.i(LocalMedia.TAG, "tier " + tr.id + " " + how + (reval ? " (etag match)" : "") + " " + (SystemClock.uptimeMillis() - t0) + "ms " + (bytes >> 10) + "KB " + name);
    }
    /** 异步本地操作回前端：window.__bridgeLocalDone(token, json)（json 是对象字面量）。 */
    private void localDone(String token, String json) {
        final String js = "try{window.__bridgeLocalDone&&window.__bridgeLocalDone(" + jsonEscape(token == null ? "" : token) + "," + (json == null ? "null" : json) + ")}catch(e){}";
        if (web != null) web.post(() -> web.evaluateJavascript(js, null));
    }

    // —— 「存到相册」——
    private void saveToGalleryAsync(String rel, String token) {
        boolean queued = localIo(() -> {
            String out;
            try { out = saveToGallery(rel); }
            catch (Throwable e) { Log.w(LocalMedia.TAG, "gallery failed: " + e); out = failJson("存到相册失败", "Couldn’t save to Photos"); }
            localDone(token, out);
        });
        if (!queued) localDone(token, failJson("手上的活太多，稍后再试", "Too busy, try again in a moment"));
    }
    private String saveToGallery(String rel) throws Exception {
        LocalNode n = localNode(rel);
        if (n == null) return failJson("文件取不到", "File not available");
        String ext = extOf(n.name);
        boolean img = LocalMedia.IMG_EXT.contains(ext), vid = LocalMedia.VID_EXT.contains(ext);
        if (!img && !vid) return failJson("只有图片和视频能存到相册", "Only photos and videos can be saved to Photos");
        String mime = mimeOf(n.name);
        String dirName = img ? Environment.DIRECTORY_PICTURES : Environment.DIRECTORY_MOVIES;
        android.content.ContentResolver cr = getContentResolver();
        if (Build.VERSION.SDK_INT >= 29) {
            android.content.ContentValues v = new android.content.ContentValues();
            v.put(MediaStore.MediaColumns.DISPLAY_NAME, n.name);
            v.put(MediaStore.MediaColumns.MIME_TYPE, mime);
            v.put(MediaStore.MediaColumns.RELATIVE_PATH, dirName + "/Bridge");
            v.put(MediaStore.MediaColumns.IS_PENDING, 1);
            Uri coll = img ? MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
                           : MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
            Uri dst = cr.insert(coll, v);
            if (dst == null) return failJson("相册拒绝了这个文件", "Photos rejected this file");
            try (InputStream in = n.src(cr).open(); java.io.OutputStream os = cr.openOutputStream(dst)) {
                if (in == null || os == null) throw new IOException("open failed");
                byte[] buf = new byte[65536]; int r; while ((r = in.read(buf)) > 0) os.write(buf, 0, r);
            } catch (Exception e) { try { cr.delete(dst, null, null); } catch (Exception ignored) {} throw e; }
            android.content.ContentValues done = new android.content.ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            cr.update(dst, done, null, null);
        } else {
            java.io.File dir = new java.io.File(Environment.getExternalStoragePublicDirectory(dirName), "Bridge");
            dir.mkdirs();
            java.io.File out = new java.io.File(dir, n.name);
            int dot = n.name.lastIndexOf('.');
            String stem = dot > 0 ? n.name.substring(0, dot) : n.name, tail = dot > 0 ? n.name.substring(dot) : "";
            for (int i = 1; out.exists() && i < 1000; i++) out = new java.io.File(dir, stem + " (" + i + ")" + tail);
            try (InputStream in = n.src(cr).open(); java.io.OutputStream os = new java.io.FileOutputStream(out)) {
                if (in == null) throw new IOException("open failed");
                byte[] buf = new byte[65536]; int r; while ((r = in.read(buf)) > 0) os.write(buf, 0, r);
            }
            android.media.MediaScannerConnection.scanFile(this, new String[]{ out.getAbsolutePath() }, new String[]{ mime }, null);
        }
        Log.i(LocalMedia.TAG, "gallery saved " + n.name + " → " + dirName + "/Bridge");
        return "{\"ok\":true,\"album\":" + jsonEscape(dirName + "/Bridge") + "}";
    }

    // —— 「设为壁纸」——
    private void startWallpaper(Uri uri, String mime) {
        try {
            Intent i = android.app.WallpaperManager.getInstance(this).getCropAndSetWallpaperIntent(uri);
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(i);
            return;
        } catch (Exception e) { Log.i(LocalMedia.TAG, "crop wallpaper intent unavailable: " + e); }
        try {
            Intent a = new Intent(Intent.ACTION_ATTACH_DATA);
            a.setDataAndType(uri, mime == null || mime.isEmpty() ? "image/*" : mime);
            a.putExtra("mimeType", mime);
            a.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent ch = Intent.createChooser(a, L.t(this, "设为壁纸", "Set as wallpaper"));
            ch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(ch);
        } catch (Exception e) { Toast.makeText(this, L.t(this, "没有可设置壁纸的应用", "No app can set the wallpaper"), Toast.LENGTH_SHORT).show(); }
    }

    // —— 「在文件管理器中显示」：打开所在文件夹（DocumentsUI 的目录 URI，系统文件管理自带 MANAGE_DOCUMENTS 不用授权）——
    private Intent revealIntent(String rel) {
        try {
            LocalNode n = localNode(rel);
            if (n == null) return null;
            String auth = EXT_STORAGE_AUTH, parentDoc;
            if (n.file != null) {
                String base = Environment.getExternalStorageDirectory().getAbsolutePath();
                java.io.File par = n.file.getParentFile();
                String p = par == null ? base : par.getAbsolutePath();
                if (!p.startsWith(base)) return null;
                String sub = p.substring(base.length());
                while (sub.startsWith("/")) sub = sub.substring(1);
                parentDoc = "primary:" + sub;
            } else {
                auth = n.docUri.getAuthority();
                String norm = normInner(n.inner);
                int s = norm == null ? -1 : norm.lastIndexOf('/');
                parentDoc = s < 0 ? DocumentsContract.getTreeDocumentId(n.root.treeUri) : resolveDocId(n.root.treeUri, norm.substring(0, s));
                if (parentDoc == null) return null;
            }
            Intent i = new Intent(Intent.ACTION_VIEW);
            i.setDataAndType(DocumentsContract.buildDocumentUri(auth, parentDoc), DocumentsContract.Document.MIME_TYPE_DIR);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            return i;
        } catch (Exception e) { return null; }
    }

    // —— 原生壁纸（nh/）：月尘 + 主页暗角 + Dock / 账户胶囊两块玻璃由原生 GL 画、垫在 WebView 底下；主页上 WebView 变透明。
    // 接口见 nh/NativeWall.java 与 web/src/lib/nativeHome.svelte.js ——
    private com.claudebridge.app.nh.NativeWall nw;
    private com.claudebridge.app.nh.NativeWall nw() {
        if (nw == null && web != null) nw = com.claudebridge.app.nh.NativeWall.create(this, web, 0xFF0F0E0C,
                script -> web.post(() -> web.evaluateJavascript(script, null)));
        return nw;
    }
    /** 主页上的触摸也交给壁纸搅动（网页版月尘在整页捕获阶段听指针：落在图标、Dock 上的也算），不吞事件 */
    @Override public boolean dispatchTouchEvent(android.view.MotionEvent ev) {
        if (nw != null) nw.touch(ev);
        return super.dispatchTouchEvent(ev);
    }

    // —— 原生视频播放器（vp/，方案 B：Media3 + SurfaceView，HDR 直通）——
    // 网页经 AndroidStore.nvOpen 交过来，盖在 WebView 上面一层；接口约定见 docs/native-video-player.md。
    private NativeStore store;
    private com.claudebridge.app.vp.VpController vp;
    private int vpAppearance = -1;   // 打开播放器前的系统栏外观（API 30+），关掉时还原
    private com.claudebridge.app.vp.VpController vp() {
        if (vp == null) vp = com.claudebridge.app.vp.VpController.create(this, new VpHostImpl());
        return vp;
    }
    private boolean vpOpen() { return vp != null && vp.isOpen(); }
    private final class VpHostImpl implements com.claudebridge.app.vp.VpController.Host {
        @Override public String t(String zh, String en) { return L.t(MainActivity.this, zh, en); }
        @Override public void js(String script) { if (web != null) web.post(() -> web.evaluateJavascript(script, null)); }
        @Override public Uri localUri(String rel) {
            try { LocalNode n = localNode(rel); return n == null ? null : n.file != null ? Uri.fromFile(n.file) : n.docUri; }
            catch (Exception e) { return null; }
        }
        @Override public long[] download(String id) {
            DownloadService.Task t = DownloadService.get(id);
            if (t == null) return null;
            String st = t.status;
            int code = "done".equals(st) ? 2 : "error".equals(st) ? 3 : "cancelled".equals(st) ? 4 : "running".equals(st) ? 1 : 0;
            return new long[]{ code, t.sent, t.total };
        }
        @Override public boolean pipSupported() { return hasPipFeature(); }
        @Override public void enterPip() { PluginPip.enterAfterClose(MainActivity.this::closePluginPageNow, MainActivity.this::enterPipNow); }
        @Override public void pipChanged() { if (Build.VERSION.SDK_INT >= 26 && hasPipFeature()) { try { setPictureInPictureParams(pipParams()); } catch (Exception ignored) {} } }
        @Override public void haptic(String kind) { if (store != null) store.haptic("tick".equals(kind) ? "tick" : "heavy"); }
        @Override public void webVisible(boolean on) { if (web != null) web.setVisibility(on ? View.VISIBLE : View.INVISIBLE); }
        @Override public void systemUi(int mode) {
            try {
                if (Build.VERSION.SDK_INT >= 30) {
                    WindowInsetsController c = getWindow().getInsetsController();
                    if (c == null) return;
                    int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                    if (mode == 0) {
                        if (vpAppearance >= 0) c.setSystemBarsAppearance(vpAppearance & mask, mask);
                        vpAppearance = -1;
                        c.show(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                        return;
                    }
                    if (vpAppearance < 0) vpAppearance = c.getSystemBarsAppearance();
                    c.setSystemBarsAppearance(0, mask);   // 播放器是黑底：系统栏图标转白
                    if (mode == 2) { c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE); c.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars()); }
                    else c.show(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                } else {
                    getWindow().getDecorView().setSystemUiVisibility(mode == 2
                            ? (View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_STABLE)
                            : View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
                }
            } catch (Exception ignored) {}
        }
        @Override public void orientation(boolean landscape) {
            try {
                setRequestedOrientation(landscape ? android.content.pm.ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                        : android.content.pm.ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
            } catch (Exception ignored) {}
        }
    }

    // —— 画中画 ——
    private android.app.PictureInPictureParams pipParams() {
        double a = pipH > 0 ? (double) pipW / pipH : 16.0 / 9;
        a = Math.max(0.42, Math.min(2.38, a));   // 系统只收 1/2.39 ~ 2.39，越界直接抛
        android.app.PictureInPictureParams.Builder b = new android.app.PictureInPictureParams.Builder()
                .setAspectRatio(new android.util.Rational((int) Math.round(a * 1000), 1000));
        if (vpOpen()) {
            // 原生视频播放器：小窗从画面本身的矩形缩出去（sourceRectHint），带 −10 / 播放暂停 / +10
            b.setAspectRatio(vp.pipAspect());
            android.graphics.Rect hint = vp.pipSourceRect();
            if (hint != null && !hint.isEmpty()) b.setSourceRectHint(hint);
            b.setActions(vp.pipActions());
            if (Build.VERSION.SDK_INT >= 31) b.setAutoEnterEnabled(vp.wantsAutoPip() && !PluginPip.pageBehind());
            return b.build();
        }
        // 插件页压在后面时不自动进（会把主界面拆进单独的任务，见 PluginPip）
        if (Build.VERSION.SDK_INT >= 31) b.setAutoEnterEnabled(pipAuto && !PluginPip.pageBehind());
        return b.build();
    }
    /** 12+ 的自动进小窗开关是事先交给系统的：播放中插件页进出任务栈（主界面回到前台、主界面关掉插件页）时按 pipParams 重交一次。 */
    private void syncPipAuto() {
        if (pipAuto && Build.VERSION.SDK_INT >= 31 && hasPipFeature()) { try { setPictureInPictureParams(pipParams()); } catch (Exception ignored) {} }
    }
    private boolean hasPipFeature() {
        return Build.VERSION.SDK_INT >= 26 && getPackageManager().hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE);
    }
    private void enterPipNow() {
        if (Build.VERSION.SDK_INT < 26) return;
        try { enterPictureInPictureMode(pipParams()); }
        catch (Exception e) { Log.w(LocalMedia.TAG, "pip failed: " + e); dispatchPip(false, false); }
    }
    private void dispatchPip(boolean active, boolean closed) {
        if (web == null) return;
        final String js = "try{window.dispatchEvent(new CustomEvent('bridge-pip',{detail:{active:" + active + (closed ? ",closed:true" : "") + "}}))}catch(e){}";
        web.post(() -> web.evaluateJavascript(js, null));
    }

    // —— 「打开方式」：把文件交给系统「用其他应用打开」chooser 的底层实现 ——
    private String sanitizeFileName(String name) {
        String n = name == null ? "file" : new java.io.File(name).getName();
        n = n.replaceAll("[\\\\/:*?\"<>|\\r\\n\\t]", "_").trim();
        return n.isEmpty() ? "file" : n;
    }
    private void toastUi(String m) { runOnUiThread(() -> Toast.makeText(MainActivity.this, m, Toast.LENGTH_SHORT).show()); }
    // 拷贝到 cache/openwith/<name>，返回 provider content URI（同名覆盖）。
    private Uri cacheToProvider(java.io.File src, String name) throws Exception {
        java.io.File dir = new java.io.File(getCacheDir(), "openwith"); dir.mkdirs();
        java.io.File out = new java.io.File(dir, name);
        try (InputStream in = new java.io.FileInputStream(src); java.io.OutputStream os = new java.io.FileOutputStream(out)) {
            byte[] buf = new byte[65536]; int n; while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
        }
        return Uri.parse("content://" + BridgeFileProvider.authority(this) + "/" + Uri.encode(name));
    }
    // 云端文件：HTTP GET（带 WebView cookie 鉴权，覆盖 admin/user 会话）→ cache/openwith/<name>。失败 null。
    private java.io.File downloadToCache(String url, String name) {
        java.net.HttpURLConnection conn = null;
        try {
            java.io.File dir = new java.io.File(getCacheDir(), "openwith"); dir.mkdirs();
            java.io.File out = new java.io.File(dir, name);
            conn = (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
            conn.setConnectTimeout(15000); conn.setReadTimeout(60000); conn.setInstanceFollowRedirects(true);
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null && !cookie.isEmpty()) conn.setRequestProperty("Cookie", cookie);
            conn.connect();
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) return null;
            try (InputStream in = conn.getInputStream(); java.io.OutputStream os = new java.io.FileOutputStream(out)) {
                byte[] buf = new byte[65536]; int n; while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
            }
            return out;
        } catch (Exception e) { return null; }
        finally { if (conn != null) conn.disconnect(); }
    }
    private void viewWith(Uri uri, String mime, String name) {
        try {
            Intent i = new Intent(Intent.ACTION_VIEW);
            i.setDataAndType(uri, (mime == null || mime.isEmpty()) ? "*/*" : mime);
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(i, L.t(this, "打开方式", "Open with"));
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(chooser);
        } catch (Exception e) { Toast.makeText(MainActivity.this, L.t(this, "没有可打开此类型的应用", "No app can open this file type"), Toast.LENGTH_SHORT).show(); }
    }
    // 把(本地/云端)文件解析成可临时授权给其他 app 的 content URI；mimeOut[0] 回填 MIME。失败 null。
    private Uri resolveContentUri(String url, String rel, String name, boolean isLocal, String[] mimeOut) throws Exception {
        String mime = mimeOf(name);
        Uri uri;
        if (isLocal) {
            LocalNode n = localNode(rel);   // 走解析缓存；size/mtime/mime 同一次 query
            if (n == null) return null;
            if (n.file != null) uri = cacheToProvider(n.file, name);
            else { uri = n.docUri; if (n.mime != null && !n.mime.isEmpty()) mime = n.mime; }
        } else {
            java.io.File dl = downloadToCache(url, name);
            if (dl == null) return null;
            uri = cacheToProvider(dl, name);
        }
        if (mimeOut != null && mimeOut.length > 0) mimeOut[0] = mime;
        return uri;
    }
    private void sendShare(Uri uri, String mime, String name) {
        try {
            Intent i = new Intent(Intent.ACTION_SEND);
            i.setType((mime == null || mime.isEmpty()) ? "*/*" : mime);
            i.putExtra(Intent.EXTRA_STREAM, uri);
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(i, L.t(this, "分享", "Share"));
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(chooser);
        } catch (Exception e) { Toast.makeText(MainActivity.this, L.t(this, "分享失败", "Couldn’t share"), Toast.LENGTH_SHORT).show(); }
    }
    // 多项分享：系统 ACTION_SEND_MULTIPLE。类型取这一批的公共类型（同大类给「大类/*」，否则「*/*」），接收方按它筛可选的应用。
    private static String mergeMime(String a, String b) {
        if (a.equals(b)) return a;
        int i = a.indexOf('/'), j = b.indexOf('/');
        if (i > 0 && j > 0 && a.substring(0, i).equals(b.substring(0, j))) return a.substring(0, i) + "/*";
        return "*/*";
    }
    private void sendShareMany(java.util.ArrayList<Uri> uris, String mime) {
        try {
            Intent i = new Intent(Intent.ACTION_SEND_MULTIPLE);
            i.setType((mime == null || mime.isEmpty()) ? "*/*" : mime);
            i.putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris);
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            // 多个 content URI 的临时读权限靠 ClipData 带给接收方（读权限的 flag 只管 data 和 ClipData 里的 URI）
            android.content.ClipData clip = android.content.ClipData.newRawUri("", uris.get(0));
            for (int k = 1; k < uris.size(); k++) clip.addItem(new android.content.ClipData.Item(uris.get(k)));
            i.setClipData(clip);
            Intent chooser = Intent.createChooser(i, L.t(this, "分享", "Share"));
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(chooser);
        } catch (Exception e) { Toast.makeText(MainActivity.this, L.t(this, "分享失败", "Couldn’t share"), Toast.LENGTH_SHORT).show(); }
    }

    private long dlId = -1;   // 「获取更新」的 DownloadManager 下载 id（-1 空闲 / -2 失败）

    /** 下载文件的 SHA-256（hex 小写）；读不到返回 null。5.8MB 量级毫秒级完成。 */
    private String sha256Of(Uri uri) {
        try (InputStream is = getContentResolver().openInputStream(uri)) {
            if (is == null) return null;
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[65536];
            int n;
            while ((n = is.read(buf)) > 0) md.update(buf, 0, n);
            StringBuilder sb = new StringBuilder();
            for (byte b : md.digest()) sb.append(String.format("%02x", b));
            return sb.toString();
        } catch (Exception e) { return null; }
    }

    /** 一个包的签名证书 SHA-256 集合（hex 小写）。API 28+ 走 signingInfo，旧设备走 signatures。 */
    private java.util.Set<String> signerDigests(PackageInfo pi) {
        java.util.Set<String> out = new java.util.HashSet<>();
        try {
            Signature[] sigs = (Build.VERSION.SDK_INT >= 28 && pi.signingInfo != null)
                    ? pi.signingInfo.getApkContentsSigners() : pi.signatures;
            if (sigs == null) return out;
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            for (Signature s : sigs) {
                md.reset();
                StringBuilder sb = new StringBuilder();
                for (byte b : md.digest(s.toByteArray())) sb.append(String.format("%02x", b));
                out.add(sb.toString());
            }
        } catch (Exception ignored) {}
        return out;
    }

    /** 更新包信任校验（自锚定）：包名必须是自己 + 签名证书必须与当前已装 app 完全一致。
        服务端下发的 sha256 与 apk 同一来源，中间人可以连包带哈希一起换；签名锚在已装
        app 里换不了，是更新链唯一不可伪造的信任根。解析不出/不匹配一律拒装（fail closed）。 */
    private boolean verifyUpdateApk(String path) { return checkUpdateApk(path) == UPD_OK; }

    // checkUpdateApk 的结果。只有「真读出来了、而且对不上」（PACKAGE / SIGNATURE）才记成被拒的版本（upd_block_code）：
    // 读不到文件、解析失败这类和包本身无关的（存储满、个别 ROM 一时解析不了）照旧只丢弃、下次启动重下。
    static final int UPD_OK = 0, UPD_UNREADABLE = 1, UPD_PACKAGE = 2, UPD_SIGNATURE = 3;
    private int checkUpdateApk(String path) {
        try {
            if (path == null || path.isEmpty()) return UPD_UNREADABLE;
            PackageManager pm = getPackageManager();
            int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
            PackageInfo apk = pm.getPackageArchiveInfo(path, flags);
            if (apk == null || apk.packageName == null) return UPD_UNREADABLE;
            if (!getPackageName().equals(apk.packageName)) return UPD_PACKAGE;
            PackageInfo own = pm.getPackageInfo(getPackageName(), flags);
            java.util.Set<String> got = signerDigests(apk), want = signerDigests(own);
            if (got.isEmpty() || want.isEmpty()) return UPD_UNREADABLE;
            return got.equals(want) ? UPD_OK : UPD_SIGNATURE;
        } catch (Exception e) { return UPD_UNREADABLE; }
    }

    /** 拿一个 PackageManager 能解析的本地 apk 文件：优先 DownloadManager 的 file:// 落盘路径
        （我们指定的 external files dir）；个别 ROM 只给 content:// → 复制成 cacheDir 临时文件。
        签名校验是 fail-closed 的，这里拿不到文件就等于拒装，所以必须留这条兜底，
        否则那些 ROM 上更新会被全部误杀。isTempOut[0]=true 表示返回的是临时文件、调用方用完要删。 */
    private java.io.File resolveApkFile(DownloadManager dm, long id, boolean[] isTempOut) {
        Cursor c = null;
        try {
            c = dm.query(new DownloadManager.Query().setFilterById(id));
            if (c != null && c.moveToFirst()) {
                String lu = c.getString(c.getColumnIndexOrThrow(DownloadManager.COLUMN_LOCAL_URI));
                if (lu != null) {
                    Uri u = Uri.parse(lu);
                    if ("file".equals(u.getScheme()) && u.getPath() != null) {
                        java.io.File f = new java.io.File(u.getPath());
                        if (f.isFile()) return f;
                    }
                }
            }
        } catch (Exception ignored) {}
        finally { if (c != null) c.close(); }
        // 兜底：从 content:// 流复制一份出来校验
        java.io.File tmp = new java.io.File(getCacheDir(), "verify-" + id + ".apk");
        try (InputStream is = getContentResolver().openInputStream(dm.getUriForDownloadedFile(id));
             java.io.OutputStream os = new java.io.FileOutputStream(tmp)) {
            if (is == null) return null;
            byte[] buf = new byte[65536];
            int n;
            while ((n = is.read(buf)) > 0) os.write(buf, 0, n);
            if (isTempOut != null && isTempOut.length > 0) isTempOut[0] = true;
            return tmp;
        } catch (Exception e) {
            try { tmp.delete(); } catch (Exception ignored) {}
            return null;
        }
    }

    // apk 下载完成后拉起系统安装器。DownloadManager 自带 content:// URI，无需自配 FileProvider。
    // 两道门：① expectedSha 非空时校验完整性（服务端 /api/app/version 给的 sha256，防下载损坏）；
    // ② verifyUpdateApk 签名校验（硬门槛，无论 sha 有没有都跑）——sha 与包同源可被一起替换，
    // 签名才是真信任根。任一不过即丢弃任务，绝不拉起安装器。
    private void install(long id, String expectedSha) {
        runOnUiThread(() -> {
            try {
                // 首次更新会被「未知来源」开关拦死且无任何提示——主动引导用户去开。
                if (Build.VERSION.SDK_INT >= 26 && !getPackageManager().canRequestPackageInstalls()) {
                    Toast.makeText(MainActivity.this, L.t(MainActivity.this, "请先允许「安装未知应用」，返回后再点一次更新",
                            "Allow “Install unknown apps” first, then come back and update again."), Toast.LENGTH_LONG).show();
                    startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                            Uri.parse("package:" + getPackageName())));
                    return;
                }
                DownloadManager dm = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
                Uri uri = dm.getUriForDownloadedFile(id);
                if (expectedSha != null && !expectedSha.isEmpty()) {
                    String got = sha256Of(uri);
                    if (got == null || !expectedSha.equalsIgnoreCase(got)) {
                        Toast.makeText(MainActivity.this, L.t(MainActivity.this, "更新包校验失败，已丢弃（下次启动会重新下载）",
                                "The update failed verification and was discarded. It will download again the next time the app starts."), Toast.LENGTH_LONG).show();
                        try { dm.remove(id); } catch (Exception ignored) {}
                        getSharedPreferences("bridge", MODE_PRIVATE).edit().remove("upd_id").remove("upd_code").remove("upd_sha").apply();
                        return;
                    }
                }
                boolean[] isTemp = new boolean[1];
                java.io.File apkFile = resolveApkFile(dm, id, isTemp);
                int check = apkFile != null ? checkUpdateApk(apkFile.getAbsolutePath()) : UPD_UNREADABLE;
                if (isTemp[0] && apkFile != null) { try { apkFile.delete(); } catch (Exception ignored) {} }
                if (check == UPD_UNREADABLE) {
                    // 读不到 / 解析不了（存储满、个别 ROM 只给 content:// 又复制失败）：和包本身无关，照旧丢弃、下次启动重下，不拉黑
                    Toast.makeText(MainActivity.this, L.t(MainActivity.this, "更新包校验失败，已丢弃（下次启动会重新下载）",
                            "The update failed verification and was discarded. It will download again the next time the app starts."), Toast.LENGTH_LONG).show();
                    try { dm.remove(id); } catch (Exception ignored) {}
                    getSharedPreferences("bridge", MODE_PRIVATE).edit().remove("upd_id").remove("upd_code").remove("upd_sha").apply();
                    return;
                }
                if (check != UPD_OK) {
                    if (check == UPD_PACKAGE) {
                        Toast.makeText(MainActivity.this, L.t(MainActivity.this, "更新包是另一个包名的 App（别的发行渠道，或是自己编译的），不能覆盖这个 App，已丢弃",
                                "The update is a different app package (another distribution channel, or a self-built copy), so it can’t replace this app and was discarded."), Toast.LENGTH_LONG).show();
                    } else {
                        // 签名对不上有两种：被人换了包，或官方换了正式签名（开源首发那一版，D16）。后一种只能卸载重装，写明白
                        Toast.makeText(MainActivity.this, L.t(MainActivity.this, "更新包的签名和已装的 App 不一致，已丢弃。如果官方说明这一版换了签名，请先卸载旧版、再装新版（要重新连接服务器，对话不会丢）；否则请从可信来源重新获取",
                                "The update’s signature doesn’t match the installed app, so it was discarded. If the release notes say this version has a new signature, uninstall the old app and install the new one (you’ll need to reconnect to your server; your conversations are kept). Otherwise, get the update from a trusted source."), Toast.LENGTH_LONG).show();
                    }
                    try { dm.remove(id); } catch (Exception ignored) {}
                    // 记下被拒的这一版（S1-4）：前端据此不再每次启动都重下十几 MB，设置里写明原因（updateBlocked）。
                    // 只在真读出了包名 / 签名、而且对不上时才记；7 天后自动失效（服务端换回了对的包、或别的意外，都还有机会再试）
                    SharedPreferences bsp = getSharedPreferences("bridge", MODE_PRIVATE);
                    int badCode = bsp.getInt("upd_code", 0);
                    bsp.edit().remove("upd_id").remove("upd_code").remove("upd_sha")
                            .putInt("upd_block_code", badCode)
                            .putString("upd_block_reason", check == UPD_PACKAGE ? "package" : "signature")
                            .putLong("upd_block_at", System.currentTimeMillis()).apply();
                    return;
                }
                Intent i = new Intent(Intent.ACTION_VIEW);
                i.setDataAndType(uri, "application/vnd.android.package-archive");
                i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(i);
            } catch (Exception ignored) {}
        });
    }

    // —— 多根本地工作空间（「本地位置」）——
    //   前端在本地 tab 根层看到一个「位置列表」，每个位置是一个已授权的根：
    //     · SAF 文件夹（mode=saf，treeUri）——ACTION_OPEN_DOCUMENT_TREE 逐个追加、可各自移除；
    //     · 整机存储（mode=all）——MANAGE_EXTERNAL_STORAGE，最多一个。
    //   相对路径 rel 形如 "<rootId>/<根内路径>"：首段是根 id 就走该根；否则整段落到首个根
    //   （兼容裸路径：助手 save_file 写 "foo.md"、旧版预览遗留 rel、Claude 手机工具默认根）。
    /** 一个已授权的本地根。 */
    private static class LocalRoot {
        final String id, mode; final Uri treeUri;   // mode: "saf" | "all"；all 的 treeUri 为 null
        LocalRoot(String id, String mode, Uri treeUri) { this.id = id; this.mode = mode; this.treeUri = treeUri; }
    }
    private boolean allFilesGranted() { return Build.VERSION.SDK_INT >= 30 && Environment.isExternalStorageManager(); }
    private LocalRoot findRoot(String id) { for (LocalRoot r : localRoots) if (r.id.equals(id)) return r; return null; }
    private LocalRoot primaryRoot() { return localRoots.isEmpty() ? null : localRoots.get(0); }
    /** 解析 rel → [根, 根内相对路径]；根可能为 null（一个根都没有）。 */
    private Object[] resolveRel(String rel) {
        String r = rel == null ? "" : rel;
        while (r.startsWith("/")) r = r.substring(1);
        int i = r.indexOf('/');
        String first = i < 0 ? r : r.substring(0, i);
        LocalRoot root = findRoot(first);
        if (root != null) return new Object[]{ root, i < 0 ? "" : r.substring(i + 1) };
        return new Object[]{ primaryRoot(), r };   // 首段非根 id → 落首个根（兼容裸路径）
    }
    private void loadLocalRoots(SharedPreferences sp) {
        localRoots.clear();
        localRootSeq = sp.getInt("localRootSeq", 0);
        String js = sp.getString("localRoots", null);
        if (js != null) {
            try {
                org.json.JSONArray arr = new org.json.JSONArray(js);
                for (int i = 0; i < arr.length(); i++) {
                    org.json.JSONObject o = arr.getJSONObject(i);
                    String id = o.optString("id", ""), mode = o.optString("mode", "saf");
                    if (id.isEmpty()) continue;
                    Uri uri = null;
                    if ("saf".equals(mode)) { String u = o.optString("uri", ""); if (u.isEmpty()) continue; try { uri = Uri.parse(u); } catch (Exception e) { continue; } }
                    localRoots.add(new LocalRoot(id, mode, uri));
                }
            } catch (Exception ignored) {}
            return;
        }
        // —— 首次：从旧单根存档迁移（localTree / fileMode=all）——
        boolean changed = false;
        String savedTree = sp.getString("localTree", null);
        if (savedTree != null) { try { localRoots.add(new LocalRoot("@r" + (++localRootSeq), "saf", Uri.parse(savedTree))); changed = true; } catch (Exception ignored) {} }
        if ("all".equals(sp.getString("fileMode", ""))) { localRoots.add(new LocalRoot("@all", "all", null)); changed = true; }
        if (changed) { saveLocalRoots(sp); sp.edit().remove("localTree").remove("fileMode").apply(); }
    }
    private void saveLocalRoots(SharedPreferences sp) {
        org.json.JSONArray arr = new org.json.JSONArray();
        for (LocalRoot r : localRoots) {
            try {
                org.json.JSONObject o = new org.json.JSONObject();
                o.put("id", r.id); o.put("mode", r.mode);
                if (r.treeUri != null) o.put("uri", r.treeUri.toString());
                arr.put(o);
            } catch (Exception ignored) {}
        }
        sp.edit().putString("localRoots", arr.toString()).putInt("localRootSeq", localRootSeq).apply();
    }
    /** SAF 文件夹显示名（tree 根 DISPLAY_NAME）；查不到给兜底。 */
    private String safRootName(Uri tree) {
        try {
            String docId = DocumentsContract.getTreeDocumentId(tree);
            Uri u = DocumentsContract.buildDocumentUriUsingTree(tree, docId);
            Cursor c = getContentResolver().query(u, new String[]{ DocumentsContract.Document.COLUMN_DISPLAY_NAME }, null, null, null);
            try { if (c != null && c.moveToFirst()) { String n = c.getString(0); if (n != null && !n.isEmpty()) return n; } } finally { if (c != null) c.close(); }
        } catch (Exception ignored) {}
        return L.t(this, "文件夹", "Folder");
    }
    private String rootName(LocalRoot r) { return "all".equals(r.mode) ? L.t(this, "整个手机存储", "All phone storage") : safRootName(r.treeUri); }
    /** 虚拟「本地位置」根：把各已授权根列成可进入的文件夹项（name=根 id、label=显示名、root=true）。 */
    private String rootsListJson() {
        StringBuilder sb = new StringBuilder("{\"items\":[");
        boolean first = true;
        for (LocalRoot r : localRoots) {
            if ("all".equals(r.mode) && !allFilesGranted()) continue;   // 整机权限被关就不列
            if (!first) sb.append(",");
            first = false;
            sb.append("{\"name\":").append(jsonEscape(r.id)).append(",\"label\":").append(jsonEscape(rootName(r)))
              .append(",\"isDir\":true,\"root\":true,\"mode\":").append(jsonEscape(r.mode)).append("}");
        }
        return sb.append("]}").toString();
    }
    /** 位置元数据（前端做 id→名字映射、面包屑翻译、管理菜单）：[{id,name,mode}]。 */
    private String rootsMetaJson() {
        StringBuilder sb = new StringBuilder("[");
        boolean first = true;
        for (LocalRoot r : localRoots) {
            if ("all".equals(r.mode) && !allFilesGranted()) continue;
            if (!first) sb.append(",");
            first = false;
            sb.append("{\"id\":").append(jsonEscape(r.id)).append(",\"name\":").append(jsonEscape(rootName(r)))
              .append(",\"mode\":").append(jsonEscape(r.mode)).append("}");
        }
        return sb.append("]").toString();
    }
    /** 追加一个 SAF 文件夹根（去重：同 tree uri 已在则复用）。 */
    private void addSafRoot(SharedPreferences sp, Uri tree) {
        for (LocalRoot r : localRoots) if ("saf".equals(r.mode) && r.treeUri != null && r.treeUri.equals(tree)) return;
        localRoots.add(new LocalRoot("@r" + (++localRootSeq), "saf", tree));
        saveLocalRoots(sp);
    }
    /** 加入「整机存储」根（最多一个）。 */
    private void addAllRoot(SharedPreferences sp) {
        for (LocalRoot r : localRoots) if ("all".equals(r.mode)) return;
        localRoots.add(new LocalRoot("@all", "all", null));
        saveLocalRoots(sp);
    }
    /** 移除某个根：SAF 释放持久权限；整机仅移出列表（系统级开关需用户自行关）。 */
    private void removeRoot(SharedPreferences sp, String id) {
        LocalRoot hit = findRoot(id);
        if (hit == null) return;
        if ("saf".equals(hit.mode) && hit.treeUri != null) {
            try { getContentResolver().releasePersistableUriPermission(hit.treeUri, Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION); } catch (Exception ignored) {}
        }
        localRoots.remove(hit);
        saveLocalRoots(sp);
    }

    // —— SAF 本地工作空间：裸 DocumentsContract 导航（项目 useAndroidX=false，不能用
    //    androidx.documentfile.DocumentFile）。tree URI → 按 "a/b/c" 逐段在 children 里
    //    按显示名找 docId 导航到目标，再 query 列目录 / openInputStream 读文件。只读。
    /** 本地文件操作的报错 JSON（前端直接把 error 显示给人）：按界面语言出文案；中文输出与原先逐字一致。 */
    private String errJson(String zh, String en) { return "{\"error\":" + jsonEscape(L.t(this, zh, en)) + "}"; }
    private String failJson(String zh, String en) { return "{\"ok\":false,\"error\":" + jsonEscape(L.t(this, zh, en)) + "}"; }
    private String jsonEscape(String s) {
        if (s == null) return "\"\"";
        StringBuilder b = new StringBuilder("\"");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"': b.append("\\\""); break;
                case '\\': b.append("\\\\"); break;
                case '\n': b.append("\\n"); break;
                case '\r': b.append("\\r"); break;
                case '\t': b.append("\\t"); break;
                default: if (c < 0x20) b.append(String.format("\\u%04x", (int) c)); else b.append(c);
            }
        }
        return b.append("\"").toString();
    }
    private String findChildDocId(Uri tree, String parentDocId, String name) {
        Uri kids = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parentDocId);
        Cursor c = null;
        try {
            c = getContentResolver().query(kids, new String[]{
                    DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME }, null, null, null);
            while (c != null && c.moveToNext()) { if (name.equals(c.getString(1))) return c.getString(0); }
        } catch (Exception ignored) {} finally { if (c != null) c.close(); }
        return null;
    }
    // —— 解析缓存（痛点②原生侧）——
    // 原先每次 /__localfile 请求都要：逐段枚举父目录找 docId（深 3 层 = 3 次 children 全量 query）+ 再 query 一次 mime，
    // 缩略再 query 一次 size/mtime；查看器左右滑、视频 seek 的每个 Range 请求都重来一遍。现在：
    //   · rel→docId 走 LRU（键 = tree uri + 根内路径，天然含根；5 分钟过期）；外部存储 provider 的 docId 就是
    //     「卷:路径」，直接拼出来、单次 query 核对显示名；其余 provider 从缓存里最长的已知祖先接着逐段找；
    //   · size/mtime/mime/显示名并成一次 query，2s 内同一文档复用（视频 seek 连发 Range）；
    //   · 写/删/改名/移动后按路径前缀失效；拿缓存的 docId 解析失败（外部改动）→ 整根失效、走原慢路径重来。
    private static final long DOCID_TTL = 5 * 60 * 1000L, DOCMETA_TTL = 2000L;
    private static final class DocEnt { final String id; final long at; DocEnt(String id, long at) { this.id = id; this.at = at; } }
    private static final class DocMeta { long size = -1, mtime = -1, at; String mime, name; }
    private final java.util.LinkedHashMap<String, DocEnt> docIdCache = new java.util.LinkedHashMap<String, DocEnt>(512, 0.75f, true) {
        @Override protected boolean removeEldestEntry(java.util.Map.Entry<String, DocEnt> e) { return size() > 4096; }
    };
    private final java.util.LinkedHashMap<String, DocMeta> docMetaCache = new java.util.LinkedHashMap<String, DocMeta>(64, 0.75f, true) {
        @Override protected boolean removeEldestEntry(java.util.Map.Entry<String, DocMeta> e) { return size() > 256; }
    };
    private final android.util.LruCache<String, int[]> dimsCache = new android.util.LruCache<>(512);
    private static String docKey(Uri tree, String norm) { return tree.toString() + "\n" + norm; }
    /** 根内路径规范化：去空段；含 . / .. 段返回 null（不进缓存，走原慢路径）。 */
    private static String normInner(String rel) {
        if (rel == null) return "";
        StringBuilder sb = new StringBuilder();
        for (String seg : rel.split("/")) {
            if (seg.isEmpty()) continue;
            if (seg.equals(".") || seg.equals("..")) return null;
            if (sb.length() > 0) sb.append('/');
            sb.append(seg);
        }
        return sb.toString();
    }
    private static String joinSegs(String[] s, int n) {
        StringBuilder b = new StringBuilder();
        for (int i = 0; i < n; i++) { if (i > 0) b.append('/'); b.append(s[i]); }
        return b.toString();
    }
    private String docCacheGet(Uri tree, String norm) {
        String k = docKey(tree, norm);
        synchronized (docIdCache) {
            DocEnt e = docIdCache.get(k);
            if (e == null) return null;
            if (SystemClock.uptimeMillis() - e.at > DOCID_TTL) { docIdCache.remove(k); return null; }
            return e.id;
        }
    }
    private void docCachePut(Uri tree, String norm, String id) {
        if (tree == null || norm == null || norm.isEmpty() || id == null) return;
        synchronized (docIdCache) { docIdCache.put(docKey(tree, norm), new DocEnt(id, SystemClock.uptimeMillis())); }
    }
    /** 失效某根内路径及其下全部子路径（norm 为空 = 整根）；元数据缓存很小，一并清掉。 */
    private void docCacheDrop(Uri tree, String norm) {
        if (tree != null) {
            String base = tree.toString() + "\n";
            String key = norm == null || norm.isEmpty() ? null : base + norm;
            synchronized (docIdCache) {
                java.util.Iterator<String> it = docIdCache.keySet().iterator();
                while (it.hasNext()) {
                    String k = it.next();
                    if (key == null ? k.startsWith(base) : (k.equals(key) || k.startsWith(key + "/"))) it.remove();
                }
            }
        }
        synchronized (docMetaCache) { docMetaCache.clear(); }
    }
    private void docCacheClear() {
        synchronized (docIdCache) { docIdCache.clear(); }
        synchronized (docMetaCache) { docMetaCache.clear(); }
    }
    /** 写类操作之后调：rel（含根 id 前缀）对应路径的解析缓存失效。返回 r 便于包在 return 上。 */
    private String invalidated(String rel, String r) {
        try {
            Object[] rr = resolveRel(rel);
            LocalRoot root = (LocalRoot) rr[0];
            String n = normInner((String) rr[1]);
            docCacheDrop(root != null ? root.treeUri : null, n == null ? "" : n);
        } catch (Exception ignored) {}
        return r;
    }
    /** 一次 query 拿 size / mtime / mime / 显示名（2s 内同一文档复用）。文档不存在 null。 */
    private DocMeta docMeta(Uri tree, String docId) {
        Uri u;
        try { u = DocumentsContract.buildDocumentUriUsingTree(tree, docId); } catch (Exception e) { return null; }
        String k = u.toString();
        long now = SystemClock.uptimeMillis();
        synchronized (docMetaCache) { DocMeta m = docMetaCache.get(k); if (m != null && now - m.at < DOCMETA_TTL) return m; }
        Cursor c = null;
        try {
            c = getContentResolver().query(u, new String[]{
                    DocumentsContract.Document.COLUMN_SIZE, DocumentsContract.Document.COLUMN_LAST_MODIFIED,
                    DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_DISPLAY_NAME }, null, null, null);
            if (c == null || !c.moveToFirst()) return null;
            DocMeta m = new DocMeta();
            m.size = c.isNull(0) ? -1 : c.getLong(0);
            m.mtime = c.isNull(1) ? -1 : c.getLong(1);
            m.mime = c.getString(2); m.name = c.getString(3); m.at = now;
            synchronized (docMetaCache) { docMetaCache.put(k, m); }
            return m;
        } catch (Exception e) { return null; } finally { if (c != null) c.close(); }
    }
    private String resolveDocId(Uri tree, String rel) {
        if (tree == null) return null;
        String rootDoc;
        try { rootDoc = DocumentsContract.getTreeDocumentId(tree); } catch (Exception e) { return null; }
        String norm = normInner(rel);
        if (norm == null) return resolveDocIdSlow(tree, rootDoc, rel);
        if (norm.isEmpty()) return rootDoc;
        String hit = docCacheGet(tree, norm);
        if (hit != null) {
            // 外部存储的 docId 就是「卷:路径」，命中即对；其余 provider（Downloads 的 msf:、云盘…）docId 不随路径变：
            // 目录 / 文件在外部被改名、删了重建后，缓存里的旧 docId 会指向别的东西或已不存在——所有调用方
            // （列目录、读写、建子项…）都经这里，统一核对一次显示名（docMeta 2s 内复用，不额外多查），对不上就失效重解析
            if (EXT_STORAGE_AUTH.equals(tree.getAuthority())) return hit;
            DocMeta hm = docMeta(tree, hit);
            if (hm != null && (hm.name == null || norm.substring(norm.lastIndexOf('/') + 1).equals(hm.name))) return hit;
            docCacheDrop(tree, norm);
        }
        // 快路径：外部存储（本机存储 / SD 卡）的 docId = 「卷:路径」——直接拼，单次 query 核对显示名。
        // FUSE 不分大小写，名字逐字比对不上就退回逐段枚举。
        if (EXT_STORAGE_AUTH.equals(tree.getAuthority())) {
            String guess = rootDoc.endsWith(":") ? rootDoc + norm : rootDoc + "/" + norm;
            DocMeta m = docMeta(tree, guess);
            if (m != null && norm.substring(norm.lastIndexOf('/') + 1).equals(m.name)) { docCachePut(tree, norm, guess); return guess; }
        }
        // 慢路径：从缓存里最长的已知祖先接着逐段枚举，每级都记进缓存
        String[] segs = norm.split("/");
        String docId = null;
        int k = segs.length - 1;
        for (; k > 0; k--) { docId = docCacheGet(tree, joinSegs(segs, k)); if (docId != null) break; }
        boolean fromCache = docId != null;
        if (!fromCache) { docId = rootDoc; k = 0; }
        for (int i = k; i < segs.length; i++) {
            String next = findChildDocId(tree, docId, segs[i]);
            if (next == null) {
                if (fromCache) { docCacheDrop(tree, ""); return resolveDocIdSlow(tree, rootDoc, norm); }
                return null;
            }
            docId = next;
            docCachePut(tree, joinSegs(segs, i + 1), docId);
        }
        return docId;
    }
    /** 原逐段枚举（不读也不写缓存）。 */
    private String resolveDocIdSlow(Uri tree, String rootDoc, String rel) {
        String docId = rootDoc;
        if (rel == null || rel.isEmpty()) return docId;
        for (String seg : rel.split("/")) {
            if (seg.isEmpty()) continue;
            docId = findChildDocId(tree, docId, seg);
            if (docId == null) return null;
        }
        return docId;
    }
    /** 一个本地文件（已解析到 File 或 SAF 文档 Uri，带 size/mtime/mime）。 */
    private static final class LocalNode {
        LocalRoot root; String inner, name, mime; java.io.File file; Uri docUri; long size = -1, mtime = -1;
        LocalMedia.Src src(android.content.ContentResolver cr) { return new LocalMedia.Src(file, docUri, cr); }
        String key() { return root.id + "/" + inner; }
    }
    /** rel → 文件节点；目录、不存在、权限已关 → null。SAF 拿缓存 docId 查不到时失效重试一次。 */
    private LocalNode localNode(String rel) {
        Object[] rr = resolveRel(rel);
        LocalRoot root = (LocalRoot) rr[0];
        if (root == null) return null;
        LocalNode n = new LocalNode();
        n.root = root; n.inner = (String) rr[1]; n.name = new java.io.File(n.inner).getName();
        if ("all".equals(root.mode)) {
            if (!allFilesGranted()) return null;
            java.io.File f = safeFile(n.inner);
            if (f == null || !f.isFile()) return null;
            n.file = f; n.size = f.length(); n.mtime = f.lastModified(); n.mime = mimeOf(n.name);
            return n;
        }
        for (int attempt = 0; attempt < 2; attempt++) {
            String docId = resolveDocId(root.treeUri, n.inner);
            if (docId == null) return null;
            DocMeta m = docMeta(root.treeUri, docId);
            // 查不到，或显示名对不上（docId 不随路径变的 provider 里文件被外部改了名）→ 失效重解析一次
            if (m == null || (attempt == 0 && m.name != null && !m.name.equals(n.name))) {
                if (attempt > 0) return null;
                String nm = normInner(n.inner);
                docCacheDrop(root.treeUri, nm == null ? "" : nm);
                continue;
            }
            if (DocumentsContract.Document.MIME_TYPE_DIR.equals(m.mime)) return null;
            n.docUri = DocumentsContract.buildDocumentUriUsingTree(root.treeUri, docId);
            n.size = m.size; n.mtime = m.mtime;
            n.mime = m.mime != null && !m.mime.isEmpty() && !"application/octet-stream".equals(m.mime) ? m.mime : mimeOf(n.name);
            return n;
        }
        return null;
    }
    // 列一个 SAF 根内目录（inner=''即根）。抽出来供多根 localList 复用。
    private String safListJson(Uri tree, String inner) {
        String docId = resolveDocId(tree, inner);
        if (docId == null) return errJson("未授权或路径不存在", "Access not granted, or the path doesn’t exist");
        Uri kids = DocumentsContract.buildChildDocumentsUriUsingTree(tree, docId);
        Cursor c = null;
        StringBuilder sb = new StringBuilder("{\"items\":[");
        try {
            c = getContentResolver().query(kids, new String[]{
                    DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_MIME_TYPE,
                    DocumentsContract.Document.COLUMN_SIZE, DocumentsContract.Document.COLUMN_LAST_MODIFIED,
                    DocumentsContract.Document.COLUMN_DOCUMENT_ID }, null, null, null);
            boolean first = true; int n = 0;
            String ni = normInner(inner), pre = ni == null ? null : (ni.isEmpty() ? "" : ni + "/");
            while (c != null && c.moveToNext()) {
                String name = c.getString(0);
                if (name == null || name.startsWith(".")) continue;   // 隐藏 dotfiles
                if (++n > 2000) break;
                if (pre != null && n <= 512) docCachePut(tree, pre + name, c.getString(4));   // 预热：列表里点开的文件不再逐段枚举
                boolean isDir = DocumentsContract.Document.MIME_TYPE_DIR.equals(c.getString(1));
                long size = c.isNull(2) ? 0 : c.getLong(2);
                long mtime = c.isNull(3) ? 0 : c.getLong(3);
                if (!first) sb.append(",");
                first = false;
                sb.append("{\"name\":").append(jsonEscape(name)).append(",\"isDir\":").append(isDir)
                  .append(",\"size\":").append(size).append(",\"mtime\":").append(mtime).append("}");
            }
        } catch (Exception e) { return errJson("读取失败", "Couldn’t load"); } finally { if (c != null) c.close(); }
        return sb.append("]}").toString();
    }
    private String localReadStr(Uri tree, String rel, boolean b64, int max) {
        String docId = resolveDocId(tree, rel);
        if (docId == null) return null;
        Uri u = DocumentsContract.buildDocumentUriUsingTree(tree, docId);
        try (InputStream is = getContentResolver().openInputStream(u)) {
            if (is == null) return null;
            java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
            byte[] buf = new byte[65536]; int r, total = 0;
            while ((r = is.read(buf)) > 0) { total += r; if (total > max) break; bo.write(buf, 0, r); }
            byte[] data = bo.toByteArray();
            return b64 ? android.util.Base64.encodeToString(data, android.util.Base64.NO_WRAP)
                       : new String(data, java.nio.charset.StandardCharsets.UTF_8);
        } catch (Exception e) { return null; }
    }
    // 分块读（SAF）：优先按文件描述符定位读；管道型 provider（网盘类）不支持定位，退回顺序跳读。
    private String localReadAt(Uri tree, String rel, long off, int len) {
        String docId = resolveDocId(tree, rel);
        if (docId == null) return null;
        Uri u = DocumentsContract.buildDocumentUriUsingTree(tree, docId);
        try (android.os.ParcelFileDescriptor pfd = getContentResolver().openFileDescriptor(u, "r")) {
            if (pfd != null) {
                try (java.io.FileInputStream fis = new java.io.FileInputStream(pfd.getFileDescriptor())) {
                    return b64Range(fis.getChannel(), off, len);
                }
            }
        } catch (Exception ignored) {}
        try (InputStream is = getContentResolver().openInputStream(u)) {
            if (is == null) return null;
            long left = off;
            while (left > 0) {
                long s = is.skip(left);
                if (s <= 0) { if (is.read() < 0) return ""; s = 1; }
                left -= s;
            }
            byte[] buf = new byte[len]; int got = 0, n;
            while (got < len && (n = is.read(buf, got, len - got)) > 0) got += n;
            return android.util.Base64.encodeToString(buf, 0, got, android.util.Base64.NO_WRAP);
        } catch (Exception e) { return null; }
    }
    private static String b64Range(java.nio.channels.FileChannel ch, long off, int len) throws java.io.IOException {
        java.nio.ByteBuffer bb = java.nio.ByteBuffer.allocate(len);
        long pos = off;
        while (bb.hasRemaining()) { int n = ch.read(bb, pos); if (n <= 0) break; pos += n; }
        return android.util.Base64.encodeToString(bb.array(), 0, bb.position(), android.util.Base64.NO_WRAP);
    }
    // 分块写的后续块（SAF）：追加到已有文件末尾（"wa"）。第一块走 localWriteImpl 新建 / 截断。
    private String localAppendImpl(Uri tree, String rel, String b64) {
        if (tree == null) return failJson("未授权", "Access not granted");
        byte[] data;
        try { data = android.util.Base64.decode(b64, android.util.Base64.DEFAULT); }
        catch (Exception e) { return failJson("内容解码失败", "Couldn’t decode the content"); }
        String docId = resolveDocId(tree, rel);
        if (docId == null) return failJson("要续写的文件不存在", "The file to append to doesn’t exist");
        Uri target = DocumentsContract.buildDocumentUriUsingTree(tree, docId);
        try (java.io.OutputStream os = getContentResolver().openOutputStream(target, "wa")) {
            if (os == null) return failJson("无法写入（权限不足？）", "Couldn’t write (missing permission?)");
            os.write(data); os.flush();
        } catch (Exception e) { return "{\"ok\":false,\"error\":" + jsonEscape(String.valueOf(e.getMessage())) + "}"; }
        return "{\"ok\":true,\"name\":" + jsonEscape(splitParent(rel)[1]) + "}";
    }
    // 父目录 docId（rel 指向文件时取其所在目录）+ 末段文件名
    private String[] splitParent(String rel) {
        String r = rel == null ? "" : rel.replaceAll("^/+|/+$", "");
        int i = r.lastIndexOf('/');
        return new String[]{ i < 0 ? "" : r.substring(0, i), i < 0 ? r : r.substring(i + 1) };
    }
    // 写文件（覆盖）：存在则截断写，不存在则 createDocument 新建。返回 {ok}/{ok:false,error}。
    private String localWriteImpl(Uri tree, String rel, String content, boolean b64) {
        if (tree == null) return failJson("未授权", "Access not granted");
        String[] pf = splitParent(rel);
        String name = pf[1];
        if (name.isEmpty() || name.startsWith(".")) return failJson("非法文件名", "Invalid file name");
        byte[] data;
        try { data = b64 ? android.util.Base64.decode(content, android.util.Base64.DEFAULT) : content.getBytes(java.nio.charset.StandardCharsets.UTF_8); }
        catch (Exception e) { return failJson("内容解码失败", "Couldn’t decode the content"); }
        try {
            String parentDocId = resolveDocId(tree, pf[0]);
            if (parentDocId == null) return failJson("目标目录不存在", "Destination folder not found");
            String existing = findChildDocId(tree, parentDocId, name);
            Uri target;
            if (existing != null) {
                target = DocumentsContract.buildDocumentUriUsingTree(tree, existing);
            } else {
                Uri parentUri = DocumentsContract.buildDocumentUriUsingTree(tree, parentDocId);
                String mime = mimeOf(name);
                target = DocumentsContract.createDocument(getContentResolver(), parentUri, mime, name);
                if (target == null) return failJson("创建文件失败", "Couldn’t create the file");
            }
            // "wt" = 截断写（覆盖旧内容）。某些 provider 不支持 wt，回退 w。
            java.io.OutputStream os = null;
            try { os = getContentResolver().openOutputStream(target, "wt"); }
            catch (Exception e) { os = getContentResolver().openOutputStream(target, "w"); }
            if (os == null) return failJson("无法写入（权限不足？）", "Couldn’t write (missing permission?)");
            try { os.write(data); os.flush(); } finally { os.close(); }
            return "{\"ok\":true,\"name\":" + jsonEscape(name) + "}";
        } catch (Exception e) { return "{\"ok\":false,\"error\":" + jsonEscape(String.valueOf(e.getMessage())) + "}"; }
    }
    private String localDeleteImpl(Uri tree, String rel) {
        if (tree == null) return failJson("未授权", "Access not granted");
        if (rel == null || rel.replaceAll("^/+|/+$", "").isEmpty()) return failJson("不能删除根", "Can’t delete the root folder");
        try {
            String docId = resolveDocId(tree, rel);
            if (docId == null) return failJson("文件不存在", "File not found");
            Uri u = DocumentsContract.buildDocumentUriUsingTree(tree, docId);
            boolean ok = DocumentsContract.deleteDocument(getContentResolver(), u);
            return ok ? "{\"ok\":true}" : failJson("删除失败", "Couldn’t delete");
        } catch (Exception e) { return "{\"ok\":false,\"error\":" + jsonEscape(String.valueOf(e.getMessage())) + "}"; }
    }
    // 递归扫描大文件（≥minBytes），按大小降序，限 limit 条 + 总遍历上限防卡死。返回 {files,truncated}。
    private String localScanImpl(Uri tree, String rel, long minBytes, int limit) {
        if (tree == null) return errJson("未授权", "Access not granted");
        String startDoc = resolveDocId(tree, rel);
        if (startDoc == null) return errJson("路径不存在", "Path not found");
        java.util.ArrayList<String> paths = new java.util.ArrayList<>();
        java.util.ArrayList<Long> sizes = new java.util.ArrayList<>();
        java.util.ArrayList<Long> mtimes = new java.util.ArrayList<>();
        // BFS：队列存 {docId, relPath}
        java.util.ArrayDeque<String[]> q = new java.util.ArrayDeque<>();
        q.add(new String[]{ startDoc, rel == null ? "" : rel.replaceAll("^/+|/+$", "") });
        int visited = 0;
        boolean truncated = false;
        while (!q.isEmpty() && visited < 8000) {
            String[] cur = q.poll();
            Uri kids = DocumentsContract.buildChildDocumentsUriUsingTree(tree, cur[0]);
            Cursor c = null;
            try {
                c = getContentResolver().query(kids, new String[]{
                        DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                        DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_SIZE,
                        DocumentsContract.Document.COLUMN_LAST_MODIFIED }, null, null, null);
                while (c != null && c.moveToNext()) {
                    if (++visited > 8000) { truncated = true; break; }
                    String cid = c.getString(0), nm = c.getString(1);
                    if (nm == null || nm.startsWith(".")) continue;
                    String childRel = cur[1].isEmpty() ? nm : cur[1] + "/" + nm;
                    if (DocumentsContract.Document.MIME_TYPE_DIR.equals(c.getString(2))) {
                        q.add(new String[]{ cid, childRel });
                    } else {
                        long sz = c.isNull(3) ? 0 : c.getLong(3);
                        if (sz >= minBytes) { paths.add(childRel); sizes.add(sz); mtimes.add(c.isNull(4) ? 0 : c.getLong(4)); }
                    }
                }
            } catch (Exception ignored) {} finally { if (c != null) c.close(); }
        }
        // 按大小降序排序索引
        Integer[] order = new Integer[paths.size()];
        for (int i = 0; i < order.length; i++) order[i] = i;
        java.util.Arrays.sort(order, (a, b) -> Long.compare(sizes.get(b), sizes.get(a)));
        int n = Math.min(order.length, Math.max(1, limit));
        if (order.length > n) truncated = true;
        StringBuilder sb = new StringBuilder("{\"files\":[");
        for (int i = 0; i < n; i++) {
            int k = order[i];
            String p = paths.get(k);
            String ext = p.contains(".") ? p.substring(p.lastIndexOf('.') + 1) : "";
            if (i > 0) sb.append(",");
            sb.append("{\"path\":").append(jsonEscape(p)).append(",\"size\":").append(sizes.get(k))
              .append(",\"mtime\":").append(mtimes.get(k)).append(",\"type\":").append(jsonEscape(ext)).append("}");
        }
        return sb.append("],\"truncated\":").append(truncated).append("}").toString();
    }
    // SAF 重命名（长按菜单）：renameDocument。同级重名先查显式报错（provider 自动加尾缀会让前端乐观名对不上）。
    private String localRenameImpl(Uri tree, String rel, String newName) {
        if (tree == null) return failJson("未授权", "Access not granted");
        if (rel == null || rel.replaceAll("^/+|/+$", "").isEmpty()) return failJson("不能重命名根", "Can’t rename the root folder");
        try {
            String[] pf = splitParent(rel);
            String parentDocId = resolveDocId(tree, pf[0]);
            if (parentDocId == null) return failJson("路径不存在", "Path not found");
            String docId = findChildDocId(tree, parentDocId, pf[1]);
            if (docId == null) return failJson("文件不存在", "File not found");
            if (findChildDocId(tree, parentDocId, newName) != null) return failJson("同名文件已存在", "An item with that name already exists");
            Uri u = DocumentsContract.buildDocumentUriUsingTree(tree, docId);
            Uri out = DocumentsContract.renameDocument(getContentResolver(), u, newName);
            return out != null ? "{\"ok\":true,\"name\":" + jsonEscape(newName) + "}" : failJson("重命名失败", "Couldn’t rename");
        } catch (Exception e) { return "{\"ok\":false,\"error\":" + jsonEscape(String.valueOf(e.getMessage())) + "}"; }
    }

    // —— 路线B 全盘模式（MANAGE_EXTERNAL_STORAGE）：直接 File API 访问整个外部存储 ——
    //    比 SAF 简单：根 = /sdcard，rel 相对它；canonicalPath 防 .. 越界。Android 11+ 仍
    //    访问不了 Android/data、Android/obb（系统对所有 app 封死），其余用户区全可读写。
    private void notifyLocalRoot() {
        if (web != null) web.post(() -> web.evaluateJavascript("try{window.__onLocalRoot&&window.__onLocalRoot()}catch(e){}", null));
    }
    private java.io.File allRoot() { return Environment.getExternalStorageDirectory(); }
    private java.io.File safeFile(String rel) {
        java.io.File root = allRoot();
        java.io.File f = new java.io.File(root, rel == null ? "" : rel);
        try {
            String rp = root.getCanonicalPath(), fp = f.getCanonicalPath();
            if (!fp.equals(rp) && !fp.startsWith(rp + java.io.File.separator)) return null;
        } catch (Exception e) { return null; }
        return f;
    }
    private String fileListJson(String rel) {
        java.io.File d = safeFile(rel);
        if (d == null || !d.isDirectory()) return errJson("目录不存在", "Folder not found");
        java.io.File[] kids = d.listFiles();
        StringBuilder sb = new StringBuilder("{\"items\":[");
        if (kids != null) {
            boolean first = true; int n = 0;
            for (java.io.File k : kids) {
                String nm = k.getName();
                if (nm.startsWith(".")) continue;
                if (++n > 2000) break;
                if (!first) sb.append(",");
                first = false;
                sb.append("{\"name\":").append(jsonEscape(nm)).append(",\"isDir\":").append(k.isDirectory())
                  .append(",\"size\":").append(k.isDirectory() ? 0 : k.length()).append(",\"mtime\":").append(k.lastModified()).append("}");
            }
        }
        return sb.append("]}").toString();
    }
    private String fileReadStr(String rel, boolean b64, int max) {
        java.io.File f = safeFile(rel);
        if (f == null || !f.isFile()) return null;
        try (InputStream is = new java.io.FileInputStream(f)) {
            java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
            byte[] buf = new byte[65536]; int r, total = 0;
            while ((r = is.read(buf)) > 0) { total += r; if (total > max) break; bo.write(buf, 0, r); }
            byte[] data = bo.toByteArray();
            return b64 ? android.util.Base64.encodeToString(data, android.util.Base64.NO_WRAP)
                       : new String(data, java.nio.charset.StandardCharsets.UTF_8);
        } catch (Exception e) { return null; }
    }
    private String fileWriteJson(String rel, String content, boolean b64) {
        java.io.File f = safeFile(rel);
        if (f == null) return failJson("非法路径", "Invalid path");
        byte[] data;
        try { data = b64 ? android.util.Base64.decode(content, android.util.Base64.DEFAULT) : content.getBytes(java.nio.charset.StandardCharsets.UTF_8); }
        catch (Exception e) { return failJson("内容解码失败", "Couldn’t decode the content"); }
        try {
            java.io.File parent = f.getParentFile();
            if (parent != null && !parent.exists()) parent.mkdirs();
            try (java.io.FileOutputStream os = new java.io.FileOutputStream(f)) { os.write(data); }
            return "{\"ok\":true,\"name\":" + jsonEscape(f.getName()) + "}";
        } catch (Exception e) { return "{\"ok\":false,\"error\":" + jsonEscape(String.valueOf(e.getMessage())) + "}"; }
    }
    private String fileReadAt(String rel, long off, int len) {
        java.io.File f = safeFile(rel);
        if (f == null || !f.isFile()) return null;
        try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(f, "r")) {
            return b64Range(raf.getChannel(), off, len);
        } catch (Exception e) { return null; }
    }
    private String fileAppendJson(String rel, String b64) {
        java.io.File f = safeFile(rel);
        if (f == null) return failJson("非法路径", "Invalid path");
        if (!f.isFile()) return failJson("要续写的文件不存在", "The file to append to doesn’t exist");
        byte[] data;
        try { data = android.util.Base64.decode(b64, android.util.Base64.DEFAULT); }
        catch (Exception e) { return failJson("内容解码失败", "Couldn’t decode the content"); }
        try (java.io.FileOutputStream os = new java.io.FileOutputStream(f, true)) { os.write(data); }
        catch (Exception e) { return "{\"ok\":false,\"error\":" + jsonEscape(String.valueOf(e.getMessage())) + "}"; }
        return "{\"ok\":true,\"name\":" + jsonEscape(f.getName()) + "}";
    }
    private boolean deleteRecursive(java.io.File f) {
        if (f.isDirectory()) { java.io.File[] k = f.listFiles(); if (k != null) for (java.io.File c : k) deleteRecursive(c); }
        return f.delete();
    }
    private String fileDeleteJson(String rel) {
        java.io.File f = safeFile(rel);
        if (f == null || f.equals(allRoot())) return failJson("非法路径", "Invalid path");
        if (!f.exists()) return failJson("不存在", "Not found");
        return deleteRecursive(f) ? "{\"ok\":true}" : failJson("删除失败", "Couldn’t delete");
    }
    private String fileScanJson(String rel, long minBytes, int limit) {
        java.io.File start = safeFile(rel);
        if (start == null || !start.isDirectory()) return errJson("路径不存在", "Path not found");
        java.util.ArrayList<java.io.File> found = new java.util.ArrayList<>();
        java.util.ArrayDeque<java.io.File> q = new java.util.ArrayDeque<>(); q.add(start);
        int visited = 0; boolean truncated = false;
        while (!q.isEmpty() && visited < 20000) {
            java.io.File[] kids = q.poll().listFiles();
            if (kids == null) continue;
            for (java.io.File k : kids) {
                if (++visited > 20000) { truncated = true; break; }
                if (k.getName().startsWith(".")) continue;
                if (k.isDirectory()) q.add(k);
                else if (k.length() >= minBytes) found.add(k);
            }
        }
        found.sort((a, b) -> Long.compare(b.length(), a.length()));
        int n = Math.min(found.size(), Math.max(1, limit));
        if (found.size() > n) truncated = true;
        String rootPath = allRoot().getAbsolutePath();
        StringBuilder sb = new StringBuilder("{\"files\":[");
        for (int i = 0; i < n; i++) {
            java.io.File k = found.get(i);
            String p = k.getAbsolutePath();
            if (p.startsWith(rootPath + "/")) p = p.substring(rootPath.length() + 1);
            String nm = k.getName(); String ext = nm.contains(".") ? nm.substring(nm.lastIndexOf('.') + 1) : "";
            if (i > 0) sb.append(",");
            sb.append("{\"path\":").append(jsonEscape(p)).append(",\"size\":").append(k.length())
              .append(",\"mtime\":").append(k.lastModified()).append(",\"type\":").append(jsonEscape(ext)).append("}");
        }
        return sb.append("],\"truncated\":").append(truncated).append("}").toString();
    }

    private String fileRenameJson(String rel, String newName) {
        java.io.File f = safeFile(rel);
        if (f == null || f.equals(allRoot())) return failJson("非法路径", "Invalid path");
        if (!f.exists()) return failJson("文件不存在", "File not found");
        java.io.File t = new java.io.File(f.getParentFile(), newName);
        if (t.exists()) return failJson("同名文件已存在", "An item with that name already exists");
        return f.renameTo(t) ? "{\"ok\":true,\"name\":" + jsonEscape(newName) + "}" : failJson("重命名失败", "Couldn’t rename");
    }

    // —— 本地 move/copy（长按菜单）：跨根通用——统一节点原语（SAF DocumentsContract / 整机 File
    //    两套后端），目录递归流式复制（COPY_MAX 条目上限防失控）。move=同根先试快路径
    //    （SAF moveDocument / File renameTo，provider 不支持自动退回），否则/跨根=复制成功后删源。
    //    注意：@JavascriptInterface 同步调用会阻塞页面 JS 线程，前端已按「条目上限 + 提示中」处理。 ——
    private static final int COPY_MAX = 3000;
    private String joinRel(String dir, String name) { return dir == null || dir.isEmpty() ? name : dir + "/" + name; }
    private boolean rootReady(LocalRoot r) { return r != null && (!"all".equals(r.mode) || allFilesGranted()); }
    private boolean badName(String n) { return n == null || n.trim().isEmpty() || n.startsWith(".") || n.contains("/") || n.contains("\\"); }
    private boolean childExists(LocalRoot r, String dirRel, String name) {
        if ("all".equals(r.mode)) { java.io.File f = safeFile(joinRel(dirRel, name)); return f != null && f.exists(); }
        String p = resolveDocId(r.treeUri, dirRel);
        return p != null && findChildDocId(r.treeUri, p, name) != null;
    }
    // 目标目录下的不冲突名：重名追加 " (n)"（与云端 uniquePath 同规则）。
    private String uniqueChildName(LocalRoot r, String dirRel, String want) {
        if (!childExists(r, dirRel, want)) return want;
        int dot = want.lastIndexOf('.');
        String base = dot > 0 ? want.substring(0, dot) : want, ext = dot > 0 ? want.substring(dot) : "";
        for (int n = 1; n < 200; n++) { String c = base + " (" + n + ")" + ext; if (!childExists(r, dirRel, c)) return c; }
        return base + " (dup)" + ext;
    }
    /** 节点是否目录；不存在返回 null。 */
    private Boolean localNodeIsDir(LocalRoot r, String rel) {
        if ("all".equals(r.mode)) { java.io.File f = safeFile(rel); return f == null || !f.exists() ? null : f.isDirectory(); }
        String docId = resolveDocId(r.treeUri, rel);
        if (docId == null) return null;
        Uri u = DocumentsContract.buildDocumentUriUsingTree(r.treeUri, docId);
        Cursor c = null;
        try {
            c = getContentResolver().query(u, new String[]{ DocumentsContract.Document.COLUMN_MIME_TYPE }, null, null, null);
            if (c != null && c.moveToFirst()) return DocumentsContract.Document.MIME_TYPE_DIR.equals(c.getString(0));
        } catch (Exception ignored) {} finally { if (c != null) c.close(); }
        return null;
    }
    /** 目录子项 [name,isDir]（复制递归用；跳 dotfiles，与列表 UI 一致）。 */
    private java.util.ArrayList<Object[]> localChildren(LocalRoot r, String dirRel) {
        java.util.ArrayList<Object[]> out = new java.util.ArrayList<>();
        if ("all".equals(r.mode)) {
            java.io.File d = safeFile(dirRel);
            java.io.File[] kids = d == null ? null : d.listFiles();
            if (kids != null) for (java.io.File k : kids) { if (!k.getName().startsWith(".")) out.add(new Object[]{ k.getName(), k.isDirectory() }); }
            return out;
        }
        String docId = resolveDocId(r.treeUri, dirRel);
        if (docId == null) return out;
        Uri kids = DocumentsContract.buildChildDocumentsUriUsingTree(r.treeUri, docId);
        Cursor c = null;
        try {
            c = getContentResolver().query(kids, new String[]{ DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_MIME_TYPE }, null, null, null);
            while (c != null && c.moveToNext()) {
                String nm = c.getString(0);
                if (nm == null || nm.startsWith(".")) continue;
                out.add(new Object[]{ nm, DocumentsContract.Document.MIME_TYPE_DIR.equals(c.getString(1)) });
            }
        } catch (Exception ignored) {} finally { if (c != null) c.close(); }
        return out;
    }
    private InputStream localOpenIn(LocalRoot r, String rel) {
        try {
            if ("all".equals(r.mode)) { java.io.File f = safeFile(rel); return f == null ? null : new java.io.FileInputStream(f); }
            String docId = resolveDocId(r.treeUri, rel);
            if (docId == null) return null;
            return getContentResolver().openInputStream(DocumentsContract.buildDocumentUriUsingTree(r.treeUri, docId));
        } catch (Exception e) { return null; }
    }
    /** 目标目录下建子目录，返回新目录 rel（名字已 unique）；失败 null。 */
    private String mkDirChild(LocalRoot r, String dirRel, String name) {
        try {
            String fname = uniqueChildName(r, dirRel, name);
            if ("all".equals(r.mode)) { java.io.File d = safeFile(joinRel(dirRel, fname)); return d != null && d.mkdirs() ? joinRel(dirRel, fname) : null; }
            String parentDocId = resolveDocId(r.treeUri, dirRel);
            if (parentDocId == null) return null;
            Uri made = DocumentsContract.createDocument(getContentResolver(), DocumentsContract.buildDocumentUriUsingTree(r.treeUri, parentDocId), DocumentsContract.Document.MIME_TYPE_DIR, fname);
            return made != null ? joinRel(dirRel, fname) : null;
        } catch (Exception e) { return null; }
    }
    /** 目标目录下建文件并打开输出流；nameOut[0]=实际文件名。失败 null。 */
    private java.io.OutputStream createFileChild(LocalRoot r, String dirRel, String name, String[] nameOut) {
        try {
            String fname = uniqueChildName(r, dirRel, name);
            nameOut[0] = fname;
            if ("all".equals(r.mode)) {
                java.io.File f = safeFile(joinRel(dirRel, fname));
                if (f == null) return null;
                java.io.File parent = f.getParentFile();
                if (parent != null && !parent.exists()) parent.mkdirs();
                return new java.io.FileOutputStream(f);
            }
            String parentDocId = resolveDocId(r.treeUri, dirRel);
            if (parentDocId == null) return null;
            Uri made = DocumentsContract.createDocument(getContentResolver(), DocumentsContract.buildDocumentUriUsingTree(r.treeUri, parentDocId), mimeOf(fname), fname);
            return made == null ? null : getContentResolver().openOutputStream(made);
        } catch (Exception e) { return null; }
    }
    /** 递归复制节点到 dstDir 下；返回目标 rel，失败 null。count 累计条目（上限 COPY_MAX）。 */
    private String copyNode(LocalRoot sr, String srcRel, boolean isDir, LocalRoot dr, String dstDir, String name, int[] count) {
        if (++count[0] > COPY_MAX) return null;
        if (isDir) {
            String made = mkDirChild(dr, dstDir, name);
            if (made == null) return null;
            for (Object[] ch : localChildren(sr, srcRel)) {
                if (copyNode(sr, joinRel(srcRel, (String) ch[0]), (Boolean) ch[1], dr, made, (String) ch[0], count) == null) return null;
            }
            return made;
        }
        String[] nameOut = new String[1];
        try (InputStream in = localOpenIn(sr, srcRel)) {
            if (in == null) return null;
            java.io.OutputStream os = createFileChild(dr, dstDir, name, nameOut);
            if (os == null) return null;
            try { byte[] buf = new byte[65536]; int n; while ((n = in.read(buf)) > 0) os.write(buf, 0, n); os.flush(); } finally { os.close(); }
            return joinRel(dstDir, nameOut[0]);
        } catch (Exception e) { return null; }
    }
    /** move/copy 总入口（srcRel/dstDirRel 均含根 id 前缀）。 */
    private String localTransfer(String srcRel, String dstDirRel, boolean move) {
        Object[] s = resolveRel(srcRel), d = resolveRel(dstDirRel);
        LocalRoot sr = (LocalRoot) s[0], dr = (LocalRoot) d[0];
        String si = (String) s[1], di = (String) d[1];
        if (!rootReady(sr) || !rootReady(dr)) return failJson("位置未授权", "Location access not granted");
        if (si.replaceAll("^/+|/+$", "").isEmpty()) return failJson("不能操作根", "Can’t move or copy the root folder");
        Boolean isDir = localNodeIsDir(sr, si);
        if (isDir == null) return failJson("源文件不存在", "Source item not found");
        String[] pf = splitParent(si);
        String name = pf[1];
        if (sr == dr) {
            if (isDir && (di.equals(si) || di.startsWith(si + "/"))) return failJson("不能放进它自己里面", "Can’t put a folder inside itself");
            if (move && di.equals(pf[0])) return failJson("已经在这个位置了", "It’s already in this location");
        }
        // 同根快路径（失败静默退回复制+删）
        if (move && sr == dr) {
            if ("all".equals(sr.mode)) {
                java.io.File f = safeFile(si), dd = safeFile(di);
                if (f != null && dd != null && dd.isDirectory()) {
                    java.io.File t = new java.io.File(dd, uniqueChildName(dr, di, name));
                    if (f.renameTo(t)) return "{\"ok\":true,\"name\":" + jsonEscape(t.getName()) + "}";
                }
            } else if (Build.VERSION.SDK_INT >= 24) {
                try {
                    String srcParent = resolveDocId(sr.treeUri, pf[0]), dstParent = resolveDocId(sr.treeUri, di);
                    String srcDoc = srcParent == null ? null : findChildDocId(sr.treeUri, srcParent, name);
                    if (srcDoc != null && dstParent != null && findChildDocId(sr.treeUri, dstParent, name) == null) {
                        Uri moved = DocumentsContract.moveDocument(getContentResolver(),
                                DocumentsContract.buildDocumentUriUsingTree(sr.treeUri, srcDoc),
                                DocumentsContract.buildDocumentUriUsingTree(sr.treeUri, srcParent),
                                DocumentsContract.buildDocumentUriUsingTree(sr.treeUri, dstParent));
                        if (moved != null) return "{\"ok\":true,\"name\":" + jsonEscape(name) + "}";
                    }
                } catch (Exception ignored) {}
            }
        }
        int[] count = new int[]{ 0 };
        String made = copyNode(sr, si, isDir, dr, di, name, count);
        if (made == null) return count[0] > COPY_MAX
                ? failJson("内容太多（上限 " + COPY_MAX + " 项）", "Too many items (limit " + String.format(java.util.Locale.US, "%,d", COPY_MAX) + ")")
                : failJson("复制失败（权限或空间不足？）", "Couldn’t copy (missing permission or out of space?)");
        if (move) {
            String del = "all".equals(sr.mode) ? fileDeleteJson(si) : localDeleteImpl(sr.treeUri, si);
            if (!del.contains("\"ok\":true")) return failJson("已复制到目标，但源删除失败", "Copied, but couldn’t delete the original");
        }
        String newName = made.contains("/") ? made.substring(made.lastIndexOf('/') + 1) : made;
        return "{\"ok\":true,\"name\":" + jsonEscape(newName) + "}";
    }

    // —— 内置下载器（DownloadService）的壳侧接线 ——
    private final Runnable dlKick = () -> runOnUiThread(() -> {
        if (web != null) web.evaluateJavascript("window.__bridgeDlKick&&window.__bridgeDlKick()", null);
    });
    private final Runnable upKick = () -> runOnUiThread(() -> {
        if (web != null) web.evaluateJavascript("window.__bridgeUpKick&&window.__bridgeUpKick()", null);
    });

    /** 是不是指向自己电脑（隧道地址或局域网直连地址）的 /api/ 链接。 */
    private boolean isBridgeApiUrl(Uri u) {
        if (u == null || u.getHost() == null || u.getPath() == null || !u.getPath().startsWith("/api/")) return false;
        SharedPreferences sp = getSharedPreferences("bridge", MODE_PRIVATE);
        for (String key : new String[]{ "bridge-server", "bridge-server-lan" }) {
            String b = sp.getString(key, "");
            if (b == null || b.isEmpty()) continue;
            Uri bu = Uri.parse(b);
            if (u.getHost().equalsIgnoreCase(bu.getHost()) && u.getPort() == bu.getPort()) return true;
        }
        return false;
    }

    /**
     * HTML 预览的站点挂载（/api/hv/<id>/…，见服务端 html-site.mjs）是自己电脑上的跨源 iframe，
     * frame-src 'self' 会把它拦成 ERR_BLOCKED_BY_CSP。只按路径前缀放行自己电脑（隧道 / 局域网直连）
     * 的 /api/hv/，其余外源照旧框不进来。页面本身带 sandbox（无 allow-same-origin），暴露面与
     * 原来的 srcdoc 回落一样。服务器地址改了要等页面重载才进 CSP，前端另有回落 srcdoc 兜底。
     */
    private String htmlSiteFrameSources() {
        StringBuilder sb = new StringBuilder();
        SharedPreferences sp = getSharedPreferences("bridge", MODE_PRIVATE);
        for (String key : new String[]{ "bridge-server", "bridge-server-lan" }) {
            String b = sp.getString(key, "");
            if (b == null || b.isEmpty()) continue;
            Uri bu = Uri.parse(b.trim());
            String sch = bu.getScheme(), host = bu.getHost();
            if (host == null || !("http".equalsIgnoreCase(sch) || "https".equalsIgnoreCase(sch))) continue;
            if (host.contains(":") && !host.startsWith("[")) host = "[" + host + "]";
            sb.append(' ').append(sch.toLowerCase()).append("://").append(host)
              .append(bu.getPort() > 0 ? ":" + bu.getPort() : "").append("/api/hv/");
        }
        return sb.toString();
    }

    /** 壳侧发起的下载（不经前端）：带上 admin token（Bearer）与 UA，交给 DownloadService。 */
    private void startNativeDownload(String url, String name, String userAgent, String id) {
        try {
            org.json.JSONObject h = new org.json.JSONObject();
            String tok = getSharedPreferences("bridge", MODE_PRIVATE).getString("bridge-token", null);
            if (tok != null && !tok.isEmpty()) h.put("Authorization", "Bearer " + tok);
            if (userAgent != null && !userAgent.isEmpty()) h.put("User-Agent", userAgent);
            String tid = DownloadService.start(this, id, new org.json.JSONArray().put(url).toString(), name, h.toString());
            if (tid.isEmpty()) return;
            String shown = name == null || name.isEmpty() ? "" : " " + DownloadService.cleanName(name);
            Toast.makeText(this, L.t(this, "开始下载", "Downloading") + shown, Toast.LENGTH_SHORT).show();
        } catch (Exception e) {
            Toast.makeText(this, L.t(this, "下载失败：", "Couldn’t download: ") + e.getMessage(), Toast.LENGTH_SHORT).show();
        }
    }

    /** 内置下载器的 JS 桥（window.BridgeDownload）。任务本体在 DownloadService 的进程级任务表里。 */
    public class BridgeDownload {
        /** 开始下载。urlsJson=["主地址","备用地址"]（局域网失败换隧道），headersJson={"Authorization":"Bearer …"}。返回任务 id，失败空串。 */
        @JavascriptInterface public String start(String id, String urlsJson, String name, String headersJson) {
            return DownloadService.start(MainActivity.this, id, urlsJson, name, headersJson);
        }
        /** 全部任务快照：[{id,name,status,sent,total,bps,error}]，status=queued/running/done/error/cancelled。 */
        @JavascriptInterface public String list() { return DownloadService.list(); }
        @JavascriptInterface public void cancel(String id) { DownloadService.cancel(id); }
        /** 从列表里清掉一条已结束的任务（文件不动）。 */
        @JavascriptInterface public void forget(String id) { DownloadService.forget(id); }
        /** 用别的 app 打开下好的文件（系统「打开方式」）。返回 false = 任务不存在或还没下完。 */
        @JavascriptInterface public boolean open(String id) {
            final DownloadService.Task t = DownloadService.get(id);
            if (t == null || !"done".equals(t.status)) return false;
            final Uri uri = DownloadService.contentUri(t);
            if (uri != null) { runOnUiThread(() -> viewWith(uri, t.mime, t.name)); return true; }
            if (t.file == null) return false;
            new Thread(() -> {   // 老系统的落盘文件：拷进 provider 再交出去（同「打开方式」的本地文件路径）
                try {
                    Uri cu = cacheToProvider(t.file, sanitizeFileName(t.name));
                    runOnUiThread(() -> viewWith(cu, t.mime, t.name));
                } catch (Exception e) { toastUi(L.t(MainActivity.this, "打不开这个文件", "Couldn’t open this file")); }
            }).start();
            return true;
        }
    }

    /** 内置上传器的 JS 桥（window.BridgeUpload）。任务本体在 UploadService 的进程级任务表里。 */
    public class BridgeUpload {
        /** 弹系统文件选择器（可多选），选好的每个文件交给 UploadService 传。optsJson={urls:[…],headers:{…},ctx:"…"}。 */
        @JavascriptInterface public void pick(String optsJson) {
            runOnUiThread(() -> {
                pendingUploadOpts = optsJson;
                try { startActivityForResult(UploadService.pickIntent(MainActivity.this), UPLOAD_PICK); }
                catch (Exception e) {
                    pendingUploadOpts = null;
                    Toast.makeText(MainActivity.this, L.t(MainActivity.this, "打不开文件选择器", "Couldn’t open the file picker"), Toast.LENGTH_SHORT).show();
                }
            });
        }
        /** 全部任务快照：[{id,name,status,note,sent,total,bps,error,at,ctx}]。 */
        @JavascriptInterface public String list() { return UploadService.list(); }
        @JavascriptInterface public void cancel(String id) { UploadService.cancel(MainActivity.this, id); }
        @JavascriptInterface public boolean retry(String id) { return UploadService.retry(MainActivity.this, id); }
        @JavascriptInterface public void forget(String id) { UploadService.forget(MainActivity.this, id); }
    }

    /** 工作区协同 · 整窗截屏（window.BridgeShot）：agent 的 workspace.screenshot 手机端路径。
        PixelCopy 拿窗口合成像素（硬件加速 WebView 也在内，View.draw 截 WebView 常见白屏）；
        长边压 1600、JPEG 80 省传输；异步回 JS：window.__bridgeShotDone(token, dataUrl|null)。 */
    public class BridgeShot {
        @JavascriptInterface public void capture(final String token) {
            runOnUiThread(() -> {
                try {
                    final View root = getWindow().getDecorView();
                    int w = root.getWidth(), h = root.getHeight();
                    if (w <= 0 || h <= 0) { shotDone(token, null); return; }
                    final Bitmap bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
                    if (Build.VERSION.SDK_INT >= 26) {
                        android.view.PixelCopy.request(getWindow(), bmp, (result) -> {
                            if (result == android.view.PixelCopy.SUCCESS) shotDone(token, bmp);
                            else { bmp.recycle(); shotDone(token, null); }
                        }, new android.os.Handler(android.os.Looper.getMainLooper()));
                    } else {
                        root.draw(new android.graphics.Canvas(bmp));
                        shotDone(token, bmp);
                    }
                } catch (Exception e) { shotDone(token, null); }
            });
        }
    }

    private void shotDone(String token, Bitmap bmp) {
        String dataUrl = null;
        if (bmp != null) {
            try {
                int w = bmp.getWidth(), h = bmp.getHeight();
                float k = Math.min(1f, 1600f / Math.max(w, h));
                Bitmap out = k < 1f ? Bitmap.createScaledBitmap(bmp, Math.round(w * k), Math.round(h * k), true) : bmp;
                java.io.ByteArrayOutputStream os = new java.io.ByteArrayOutputStream();
                if (out.compress(Bitmap.CompressFormat.JPEG, 80, os)) {
                    dataUrl = "data:image/jpeg;base64," + android.util.Base64.encodeToString(os.toByteArray(), android.util.Base64.NO_WRAP);
                }
                if (out != bmp) out.recycle();
            } catch (Exception ignored) { }
            bmp.recycle();
        }
        final String js = "try{window.__bridgeShotDone&&window.__bridgeShotDone(" + jsonEscape(token == null ? "" : token) + "," + (dataUrl == null ? "null" : jsonEscape(dataUrl)) + ")}catch(e){}";
        if (web != null) web.post(() -> web.evaluateJavascript(js, null));
    }

    /** 暴露给前端 JS（window.AndroidStore）。① 原生持久化 token/地址（进程被杀不丢）；
        ② 获取更新：appVersionCode 供前端比对，startUpdate 用 DownloadManager 下载，updateProgress 轮询进度、完成即装。
        非 static（持有 Activity）以便用 DownloadManager / startActivity。 */
    /** 「扫一扫」原生相机的 JS 桥：start(cam) / stop / useCam(id) / zoom(倍率) / roi(取景框) / focus(u,v) / torch / again。
        事件经 window.__bridgeScan 回网页（ready / frame / shot / result / error）。 */
    public class BridgeScan {
        @JavascriptInterface public int version() { return 1; }
        @JavascriptInterface public void start(String cam) {
            if (checkSelfPermission(android.Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) { scanCam.start(cam); return; }
            pendingScanCam = cam == null ? "" : cam;
            runOnUiThread(() -> requestPermissions(new String[]{ android.Manifest.permission.CAMERA }, SCAN_PERM));
        }
        @JavascriptInterface public void stop() { pendingScanCam = null; scanCam.stop(); }
        @JavascriptInterface public void useCam(String id) { scanCam.useCam(id); }
        @JavascriptInterface public void zoom(float z) { scanCam.zoom(z); }
        @JavascriptInterface public void roi(float u0, float v0, float u1, float v1) { scanCam.setRoi(u0, v0, u1, v1); }
        @JavascriptInterface public void focus(float u, float v) { scanCam.focus(u, v); }
        @JavascriptInterface public void torch(boolean on) { scanCam.torch(on); }
        @JavascriptInterface public void again() { scanCam.again(); }
    }

    /** Antigravity 原生语音输入的 JS 桥：start(token) / stop(token) / cancel(token) / level() / release(id)。
        事件经 window.__bridgeVoice 回网页（started / stopped / autostop / error）。 */
    public class BridgeVoice {
        @JavascriptInterface public int version() { return 1; }
        @JavascriptInterface public void start(String token) {
            if (token == null || token.isEmpty()) return;
            if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                pendingVoiceToken = null;
                voiceRec.start(token);
                return;
            }
            pendingVoiceToken = token;
            runOnUiThread(() -> requestPermissions(new String[]{ android.Manifest.permission.RECORD_AUDIO }, VOICE_PERM));
        }
        @JavascriptInterface public void stop(String token) {
            if (token != null && token.equals(pendingVoiceToken)) {
                pendingVoiceToken = null;
                voiceRec.emitStoppedEmpty(token);
                return;
            }
            voiceRec.stop(token);
        }
        @JavascriptInterface public void cancel(String token) {
            if (token == null || token.equals(pendingVoiceToken)) pendingVoiceToken = null;
            voiceRec.cancel(token);
        }
        @JavascriptInterface public float level() {
            return voiceRec != null ? voiceRec.level() : 0.04f;
        }
        @JavascriptInterface public void release(String id) {
            if (voiceRec != null) voiceRec.releaseFile(id);
        }
    }

    public class NativeStore {
        private final SharedPreferences sp;
        NativeStore(SharedPreferences sp) { this.sp = sp; }
        // 键白名单：只放行前端约定的 bridge- 前缀（token/地址/主题等都是）。把任意 KV
        // 读写面收掉——upd_id/upd_sha 这类壳内部状态不暴露给页面 JS 改写。
        private boolean okKey(String k) { return k != null && k.startsWith("bridge-"); }
        @JavascriptInterface public String get(String k) { return okKey(k) ? sp.getString(k, null) : null; }
        @JavascriptInterface public void set(String k, String v) { if (okKey(k)) sp.edit().putString(k, v).apply(); }
        @JavascriptInterface public void remove(String k) { if (okKey(k)) sp.edit().remove(k).apply(); }
        /** 界面语言（web/src/lib/i18n.js 每次启动与切换时调）：只收 'zh' / 'en'，存 L.KEY。
            原生通知 / 悬浮胶囊 / 输入法状态条 / Toast 显示时现读（L.t）；真变了才刷新已经挂在系统里的通道名与常驻通知。 */
        @JavascriptInterface public void setLang(String lang) {
            if (L.set(MainActivity.this, lang)) runOnUiThread(MainActivity.this::refreshNativeLang);
        }
        /** 打开第三方插件的页面（前端 lib/pluginPanels.svelte.js）：另起干净 WebView（PluginPageActivity，不挂原生桥），
            不在主 WebView 里嵌——这里的原生桥会注入所有帧。只收 http(s) 且路径在 /plugins/ 下的地址。 */
        @JavascriptInterface public void openPluginPage(String url, String title, boolean dark) {
            Uri u = url == null ? null : Uri.parse(url);
            if (u == null || !("https".equals(u.getScheme()) || "http".equals(u.getScheme())) || u.getPath() == null || !u.getPath().startsWith("/plugins/")) return;
            runOnUiThread(() -> {
                // 编号用开机以来的单调钟：进程被杀重来后不会和系统恢复回来的旧插件页撞号
                long seq = Math.max(System.nanoTime(), plugSeq + 1);
                plugUrl = url; plugTitle = title == null ? "" : title; plugDark = dark; plugSeq = seq;
                plugResumeWanted = false;
                // 上一个插件页实例被回收、记录还压在栈里（新页 onCreate 靠 live 收不掉它）：先清扫，清扫完的 onResume 再开新页。
                // 主界面不在前台就都等 onResume，免得清扫那一下把整个应用从后台拽到前台。
                if (PluginPageActivity.hasDeadRecord()) {
                    plugSweepWanted = true;
                    plugOpenAfterSweep = true;
                    if (inForeground) runPluginSweep();
                    return;
                }
                plugOpenAfterSweep = false;
                launchPluginPage(false);
            });
        }
        /** 插件页宿主能力：冷启动 / 页面还没起好时记下的中转请求 {req,kind,plugin}（JSON 字符串，取一次即清；没有返回 null）。
            onResume 的派发与这里可能前后脚都拿到同一条，网页按 req 去重。 */
        @JavascriptInterface public String takePluginHost() {
            synchronized (PLUGIN_HOST_LOCK) { String s = pendingPluginHost; pendingPluginHost = null; return s; }
        }
        /** 有没有能切回的插件页（nav 跳到主界面之后，nav.js 的 closeTopLayer 在「原生返回」记录有效时先问这里，
            真才调 resumePluginPage 并吞掉这次返回；假就照常逐级关层、到底 moveTaskToBack，绝不把插件页翻出来）。
            判断口径——两条都要成立：
              ① 主界面记着当前插件页（plugUrl 非空）：用户关掉的（插件页自己 finish、点通知 CLEAR_TOP 清栈、closePluginPage）、
                 被新开的页顶替的都已按编号清掉，resumePluginPage 手里有地址，实例没了也能按它重建；
              ② 栈里真有这一页（PluginPageActivity.resumable）：活着的实例，或死记录清扫认为还在的那条
                 （实例被系统回收、记录还压在栈里，切回时系统按记录重建）。
            进程被杀后只恢复了主界面的，两边记录都没了，回 false。跑在 JavaBridge 线程上，读的都是 volatile 快照；
            切的时候 resumePluginPage 在 UI 线程上再判一次，万一前后脚变了最多是这次返回被吞掉、什么都没发生。 */
        @JavascriptInterface public boolean hasPluginPage() {
            return plugUrl != null && PluginPageActivity.resumable();
        }
        /** 选择器 / 授权办完（已 POST complete，取消也算），或 nav 跳过来之后用户按返回：把压在后面的插件页切回前台。
            主界面这时不在前台（系统选择器还盖着）就等 onResume。 */
        @JavascriptInterface public void resumePluginPage() {
            runOnUiThread(() -> {
                if (plugUrl == null || PluginPageActivity.liveInFront()) return;   // 已经在前台：什么都不用做
                if (!inForeground) { plugResumeWanted = true; return; }
                plugResumeWanted = false;
                bringPluginPage();
            });
        }
        /** 关掉插件页（不管它在前台还是压在后面），记录一并清掉，之后 resumePluginPage 不再把它弹出来。 */
        @JavascriptInterface public void closePluginPage() { runOnUiThread(MainActivity.this::closePluginPageNow); }

        // —— 本地工作空间（多根「本地位置」）：前端 lib/localfs.js 调这些。——
        //   rel 形如 "<rootId>/<根内路径>"；rel=='' 列位置列表；resolveRel 负责选根/兼容裸路径。
        @JavascriptInterface public boolean hasLocalRoot() { return !localRoots.isEmpty(); }
        @JavascriptInterface public boolean hasAllFiles() { return allFilesGranted(); }
        /** 位置列表 [{id,name,mode}]（前端做 id→名字映射/面包屑/管理菜单）。 */
        @JavascriptInterface public String localRoots() { return rootsMetaJson(); }
        // 「授权整个手机」：已授→直接加「整机」根并回调；未授→跳系统设置开关，onResume 回来确认。仅 Android 11+。
        @JavascriptInterface public void requestAllFiles() {
            runOnUiThread(() -> {
                if (Build.VERSION.SDK_INT < 30) { Toast.makeText(MainActivity.this, L.t(MainActivity.this, "全盘授权需 Android 11+，请改用「选择文件夹」",
                        "All files access requires Android 11 or later. Use “Choose a phone folder” instead."), Toast.LENGTH_LONG).show(); return; }
                if (Environment.isExternalStorageManager()) { addAllRoot(sp); notifyLocalRoot(); return; }
                pendingAllFiles = true;
                try { startActivity(new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:" + getPackageName()))); }
                catch (Exception e) { try { startActivity(new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION)); } catch (Exception e2) { Toast.makeText(MainActivity.this, L.t(MainActivity.this, "打不开权限设置", "Couldn’t open permission settings"), Toast.LENGTH_SHORT).show(); } }
            });
        }
        /** 兼容旧前端：单根时给根名，多根给「本地文件夹」，无根 null。新前端用 localRoots() 拿逐个名字。 */
        @JavascriptInterface public String localRootName() {
            if (localRoots.isEmpty()) return null;
            if (localRoots.size() == 1) return rootName(localRoots.get(0));
            return L.t(MainActivity.this, "本地文件夹", "Local folders");
        }
        // 选一个手机文件夹【追加】为本地位置（结果在 onActivityResult(LOCAL_PICK) 里落库，再回调前端）。
        @JavascriptInterface public void pickLocalRoot() {
            runOnUiThread(() -> {
                try {
                    Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
                    // 读+写：浏览只用读，但让 Claude 也能写/删授权文件夹，故一并请求写权限。
                    i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
                    startActivityForResult(i, LOCAL_PICK);
                } catch (Exception e) { Toast.makeText(MainActivity.this, L.t(MainActivity.this, "打不开文件夹选择器", "Couldn’t open the folder picker"), Toast.LENGTH_SHORT).show(); }
            });
        }
        /** 移除某个本地位置（SAF 释放持久权限；整机仅移出列表）。 */
        @JavascriptInterface public void removeLocalRoot(String id) { docCacheClear(); removeRoot(sp, id); }
        /** 清空全部本地位置（释放所有 SAF 权限）。 */
        @JavascriptInterface public void clearLocalRoot() {
            for (LocalRoot r : localRoots) {
                if ("saf".equals(r.mode) && r.treeUri != null) {
                    try { getContentResolver().releasePersistableUriPermission(r.treeUri, Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION); } catch (Exception ignored) {}
                }
            }
            localRoots.clear();
            docCacheClear();
            saveLocalRoots(sp);
        }
        /** 新 apk 能力探测：/__localfile&thumb=1 本地媒体缩略图（图片+视频）可用。 */
        @JavascriptInterface public boolean hasLocalThumb() { return true; }
        /** 能力探测（v9.46 起）：https://appassets.androidplatform.net/__lan/<path> 局域网媒体代理可用（见 LanProxy）。 */
        @JavascriptInterface public boolean hasLanProxy() { return true; }
        /** 能力探测（v9.63 起）：局域网代理转发 HTML 预览的站点挂载（/__lan/api/hv/…）时带上 CSP sandbox 等安全头，
            页里 target=_blank 不会把 app 顶掉——前端据此让预览 iframe 走代理（不然 iframe 里的图片 / 音视频被当混合内容拦）。 */
        @JavascriptInterface public boolean hasLanSiteProxy() { return true; }
        /** 新 apk 能力探测：衍生档 &thumb=grid|preview|poster|max、HEIC→JPEG（&as=jpeg）、
            缓存头（ETag/max-age）、rel→docId 解析缓存都在。旧 apk 没这个方法 → 前端走老逻辑。 */
        @JavascriptInterface public boolean hasLocalPreview() { return true; }
        /** 能力探测（11-14 起）：原图请求不再悄悄降到 max 档（HEIC 按原分辨率转 JPEG）、&region=x,y,w,h&w= 原图区域块。
            没这个方法的 apk 原图仍可能被原生降档、也切不了块 → 前端不发区域块请求。 */
        @JavascriptInterface public boolean hasLocalRegion() { return true; }
        /** 单文件元数据（走解析缓存，一次 query）：{ok,name,size,mtime,mime}；目录/不存在 {ok:false}。 */
        @JavascriptInterface public String localStat(String rel) {
            LocalNode n = localNode(rel);
            if (n == null) return "{\"ok\":false}";
            return "{\"ok\":true,\"name\":" + jsonEscape(n.name) + ",\"size\":" + n.size + ",\"mtime\":" + n.mtime + ",\"mime\":" + jsonEscape(n.mime) + "}";
        }
        /** 媒体信息（尺寸/拍摄时间/相机/参数/城市级地点/时长）。读文件头 + 可能反地理编码（≤3s），异步：
            完成回 window.__bridgeLocalDone(token, json)。GPS 只出城市级（坐标先取两位小数再查），不回精确坐标。 */
        @JavascriptInterface public void localExif(String rel, String token) {
            boolean queued = localIo(() -> {
                String out;
                try {
                    LocalNode n = localNode(rel);
                    out = n == null ? "{\"ok\":false}" : LocalMedia.exifJson(MainActivity.this, n.src(getContentResolver()), extOf(n.name));
                } catch (Throwable e) { out = "{\"ok\":false}"; }
                localDone(token, out);
            });
            if (!queued) localDone(token, "{\"ok\":false}");
        }
        /** 「存到相册」：拷进 MediaStore（Pictures/Bridge 或 Movies/Bridge）。Android 9 及以下先要存储写权限。异步回 __bridgeLocalDone。 */
        @JavascriptInterface public boolean hasSaveToGallery() { return true; }
        @JavascriptInterface public void localSaveToGallery(String rel, String token) {
            if (Build.VERSION.SDK_INT < 29 && checkSelfPermission(android.Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
                boolean ask;
                synchronized (pendingGallery) {
                    if (pendingGallery.size() >= 8) { localDone(token, failJson("手上的活太多，稍后再试", "Too busy, try again in a moment")); return; }
                    ask = pendingGallery.isEmpty();   // 弹窗已经在等结果的，只排队、不再叠一个弹窗
                    pendingGallery.add(new String[]{ rel, token });
                }
                if (ask) runOnUiThread(() -> requestPermissions(new String[]{ android.Manifest.permission.WRITE_EXTERNAL_STORAGE }, GALLERY_PERM));
                return;
            }
            saveToGalleryAsync(rel, token);
        }
        /** 「设为壁纸」：系统壁纸裁剪页（WallpaperManager.getCropAndSetWallpaperIntent），不行退回「设置为…」选择器。 */
        @JavascriptInterface public boolean hasSetWallpaper() { return true; }
        @JavascriptInterface public void localSetWallpaper(String rel) {
            boolean queued = localIo(() -> {
                try {
                    LocalNode n = localNode(rel);
                    if (n == null) { toastUi(L.t(MainActivity.this, "文件取不到", "File not available")); return; }
                    String fname = sanitizeFileName(n.name);
                    String[] mo = new String[]{ mimeOf(fname) };
                    Uri uri = resolveContentUri(null, rel, fname, true, mo);
                    if (uri == null) { toastUi(L.t(MainActivity.this, "文件取不到", "File not available")); return; }
                    final Uri fUri = uri; final String fMime = mo[0];
                    runOnUiThread(() -> startWallpaper(fUri, fMime));
                } catch (Exception e) { toastUi(L.t(MainActivity.this, "设置壁纸失败", "Couldn’t set the wallpaper")); }
            });
            if (!queued) toastUi(L.t(MainActivity.this, "手上的活太多，稍后再试", "Too busy, try again in a moment"));
        }
        /** 「在文件管理器中显示」：系统文件（DocumentsUI）或厂商文件管理打开所在文件夹。各家 ROM 支持不一，先 canReveal 探测。 */
        @JavascriptInterface public boolean canReveal() {
            try {
                Intent i = new Intent(Intent.ACTION_VIEW);
                i.setDataAndType(DocumentsContract.buildDocumentUri(EXT_STORAGE_AUTH, "primary:"), DocumentsContract.Document.MIME_TYPE_DIR);
                return i.resolveActivity(getPackageManager()) != null;
            } catch (Exception e) { return false; }
        }
        @JavascriptInterface public boolean localReveal(String rel) {
            Intent i = revealIntent(rel);
            if (i == null || i.resolveActivity(getPackageManager()) == null) return false;
            runOnUiThread(() -> {
                try { startActivity(i); }
                catch (Exception e) { Toast.makeText(MainActivity.this, L.t(MainActivity.this, "打不开文件管理器", "Couldn’t open the file manager"), Toast.LENGTH_SHORT).show(); }
            });
            return true;
        }
        // —— 画中画 / 常亮（VideoPlayer / MediaViewer）——
        //   进出 PiP 都会派发 window 事件 bridge-pip {active, closed?}；小窗里藏掉其余界面是前端的事。
        @JavascriptInterface public boolean hasPip() { return hasPipFeature(); }
        /** 立刻进画中画（按视频宽高比，限制在系统允许的 0.42–2.38）。返回 false = 系统不支持。
            插件页压在后面时先关掉它再进（见 PluginPip）。 */
        @JavascriptInterface public boolean enterPip(int w, int h) {
            if (!hasPip()) return false;
            if (w > 0 && h > 0) { pipW = w; pipH = h; }
            runOnUiThread(() -> PluginPip.enterAfterClose(MainActivity.this::closePluginPageNow, MainActivity.this::enterPipNow));
            return true;
        }
        /** 播放中开、暂停/关查看器时关：开着时按 Home 离开自动进 PiP（Android 12+ 系统自动进，过渡更顺）。 */
        @JavascriptInterface public void setPipAuto(boolean on, int w, int h) {
            pipAuto = on;
            if (w > 0 && h > 0) { pipW = w; pipH = h; }
            if (Build.VERSION.SDK_INT >= 31 && hasPip()) runOnUiThread(() -> { try { setPictureInPictureParams(pipParams()); } catch (Exception ignored) {} });
        }
        /** 视频播放时屏幕常亮（FLAG_KEEP_SCREEN_ON），暂停/关闭时撤掉。 */
        @JavascriptInterface public void keepScreenOn(boolean on) {
            runOnUiThread(() -> {
                if (on) getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }
        @JavascriptInterface public String localList(String rel) {
            if (rel == null || rel.isEmpty()) return rootsListJson();   // 虚拟「本地位置」根
            Object[] rr = resolveRel(rel);
            LocalRoot root = (LocalRoot) rr[0]; String inner = (String) rr[1];
            if (root == null) return errJson("未授权", "Access not granted");
            if ("all".equals(root.mode)) return allFilesGranted() ? fileListJson(inner) : errJson("整机访问权限已关闭", "All files access is off");
            return safListJson(root.treeUri, inner);
        }
        // 读/写/删/扫描：整机根走 File API（fileXxx），SAF 文件夹根走 DocumentsContract（localXxxImpl）。
        @JavascriptInterface public String localReadText(String rel) {
            Object[] rr = resolveRel(rel); LocalRoot r = (LocalRoot) rr[0]; String inner = (String) rr[1];
            if (r == null) return null;
            return "all".equals(r.mode) ? (allFilesGranted() ? fileReadStr(inner, false, 2 * 1024 * 1024) : null) : localReadStr(r.treeUri, inner, false, 2 * 1024 * 1024);
        }
        @JavascriptInterface public String localReadB64(String rel) {
            Object[] rr = resolveRel(rel); LocalRoot r = (LocalRoot) rr[0]; String inner = (String) rr[1];
            if (r == null) return null;
            return "all".equals(r.mode) ? (allFilesGranted() ? fileReadStr(inner, true, 8 * 1024 * 1024) : null) : localReadStr(r.treeUri, inner, true, 8 * 1024 * 1024);
        }
        // 分块读：从 offset 起最多 length 字节（单次封顶 4MB），回 base64；到文件尾回 ""，出错回 null。
        // 前端（localfs.js localReadBlob）一块块拼成 Blob 再分段上传，代替整份 localReadB64（封顶 8MB、整串过 JS 桥）。
        @JavascriptInterface public String localReadB64At(String rel, double offset, double length) {
            Object[] rr = resolveRel(rel); LocalRoot r = (LocalRoot) rr[0]; String inner = (String) rr[1];
            if (r == null) return null;
            long off = (long) Math.max(0, offset);
            int len = (int) Math.max(0, Math.min(length, 4 * 1024 * 1024));
            return "all".equals(r.mode) ? (allFilesGranted() ? fileReadAt(inner, off, len) : null) : localReadAt(r.treeUri, inner, off, len);
        }
        // 分块写：append=false 新建或截断写第一块（同 localWrite），true 追加到文件末尾。回 {ok,name}/{ok:false,error}。
        // 前端（localfs.js localWriteBlob）按 2MB 一块写大附件，免得几十 MB 的 base64 一次过 JS 桥。
        @JavascriptInterface public String localWriteB64Chunk(String rel, String b64, boolean append) {
            if (!append) return localWrite(rel, b64, true);
            invalidated(rel, null);
            Object[] rr = resolveRel(rel); LocalRoot r = (LocalRoot) rr[0]; String inner = (String) rr[1];
            if (r == null) return failJson("未授权本地位置", "Location access not granted");
            return invalidated(rel, "all".equals(r.mode) ? (allFilesGranted() ? fileAppendJson(inner, b64) : failJson("整机访问权限已关闭", "All files access is off")) : localAppendImpl(r.treeUri, inner, b64));
        }
        // 写类操作：前后各失效一次目标路径的解析缓存——操作前保证按最新目录结构解析（不拿外部改动前的旧 docId 去删/写），
        // 操作后让已改掉的路径重新解析。
        @JavascriptInterface public String localWrite(String rel, String content, boolean b64) {
            invalidated(rel, null);
            Object[] rr = resolveRel(rel); LocalRoot r = (LocalRoot) rr[0]; String inner = (String) rr[1];
            if (r == null) return failJson("未授权本地位置", "Location access not granted");
            return invalidated(rel, "all".equals(r.mode) ? (allFilesGranted() ? fileWriteJson(inner, content, b64) : failJson("整机访问权限已关闭", "All files access is off")) : localWriteImpl(r.treeUri, inner, content, b64));
        }
        @JavascriptInterface public String localDelete(String rel) {
            invalidated(rel, null);
            Object[] rr = resolveRel(rel); LocalRoot r = (LocalRoot) rr[0]; String inner = (String) rr[1];
            if (r == null) return failJson("未授权本地位置", "Location access not granted");
            return invalidated(rel, "all".equals(r.mode) ? (allFilesGranted() ? fileDeleteJson(inner) : failJson("整机访问权限已关闭", "All files access is off")) : localDeleteImpl(r.treeUri, inner));
        }
        @JavascriptInterface public String localScan(String rel, double minSizeMB, double limit) {
            long minBytes = (long) (Math.max(0, minSizeMB) * 1024 * 1024);
            int lim = (int) Math.max(1, Math.min(limit, 500));
            Object[] rr = resolveRel(rel); LocalRoot r = (LocalRoot) rr[0]; String inner = (String) rr[1];
            if (r == null) return errJson("未授权本地位置", "Location access not granted");
            return "all".equals(r.mode) ? (allFilesGranted() ? fileScanJson(inner, minBytes, lim) : errJson("整机访问权限已关闭", "All files access is off")) : localScanImpl(r.treeUri, inner, minBytes, lim);
        }
        // —— 长按菜单写操作：重命名 / 移动 / 复制（删除=上面的 localDelete）。整机根走 File，SAF 根走 DocumentsContract。 ——
        @JavascriptInterface public String localRename(String rel, String newName) {
            if (badName(newName)) return failJson("名称无效", "Invalid name");
            invalidated(rel, null);
            Object[] rr = resolveRel(rel); LocalRoot r = (LocalRoot) rr[0]; String inner = (String) rr[1];
            if (r == null) return failJson("未授权本地位置", "Location access not granted");
            String res = "all".equals(r.mode) ? (allFilesGranted() ? fileRenameJson(inner, newName) : failJson("整机访问权限已关闭", "All files access is off")) : localRenameImpl(r.treeUri, inner, newName);
            int sl = rel == null ? -1 : rel.lastIndexOf('/');
            invalidated(sl < 0 ? newName : rel.substring(0, sl + 1) + newName, null);   // 新名字处若有旧缓存（之前同名文件）也清掉
            return invalidated(rel, res);
        }
        @JavascriptInterface public String localMove(String srcRel, String destDirRel) {
            invalidated(srcRel, null); invalidated(destDirRel, null);
            String res = localTransfer(srcRel, destDirRel, true);
            invalidated(destDirRel, null);
            return invalidated(srcRel, res);
        }
        @JavascriptInterface public String localCopy(String srcRel, String destDirRel) {
            invalidated(destDirRel, null);
            return invalidated(destDirRel, localTransfer(srcRel, destDirRel, false));
        }
        // 退出全盘模式（移除「整机」位置）。系统设置里的权限开关需用户自行关。
        @JavascriptInterface public void exitAllFiles() { docCacheClear(); removeRoot(sp, "@all"); }

        // 「打开方式」：用其他安卓应用打开文件。本地 SAF=直接 content URI；本地全盘=拷 cache；云端=HTTP 拉 cache。
        // 网络/拷贝在后台线程，拿到 URI 后回 UI 线程弹 chooser。url 仅云端用（前端拼好的 /api/file 绝对地址）。
        @JavascriptInterface public void openWith(String url, String rel, String name, boolean isLocal) {
            toastUi(L.t(MainActivity.this, "正在准备打开…", "Preparing to open…"));
            new Thread(() -> {
                try {
                    String fname = sanitizeFileName(name);
                    String[] mo = new String[]{ mimeOf(fname) };
                    Uri uri = resolveContentUri(url, rel, fname, isLocal, mo);
                    if (uri == null) { toastUi(L.t(MainActivity.this, "文件取不到，打开失败", "Couldn’t open: file not available")); return; }
                    final Uri fUri = uri; final String fMime = mo[0]; final String fName = fname;
                    runOnUiThread(() -> viewWith(fUri, fMime, fName));
                } catch (Exception e) { toastUi(L.t(MainActivity.this, "打开失败：", "Couldn’t open: ") + String.valueOf(e.getMessage())); }
            }).start();
        }
        // 「分享」：走系统 ACTION_SEND 转发文件（取文件逻辑同 openWith，意图改成分享）。
        @JavascriptInterface public void shareFile(String url, String rel, String name, boolean isLocal) {
            toastUi(L.t(MainActivity.this, "正在准备分享…", "Preparing to share…"));
            new Thread(() -> {
                try {
                    String fname = sanitizeFileName(name);
                    String[] mo = new String[]{ mimeOf(fname) };
                    Uri uri = resolveContentUri(url, rel, fname, isLocal, mo);
                    if (uri == null) { toastUi(L.t(MainActivity.this, "文件取不到，分享失败", "Couldn’t share: file not available")); return; }
                    final Uri fUri = uri; final String fMime = mo[0]; final String fName = fname;
                    runOnUiThread(() -> sendShare(fUri, fMime, fName));
                } catch (Exception e) { toastUi(L.t(MainActivity.this, "分享失败：", "Couldn’t share: ") + String.valueOf(e.getMessage())); }
            }).start();
        }
        // 「分享」多项（工作空间多选后的动作栏）：json＝[{url, rel, name, isLocal}]，每一项取文件的逻辑同 shareFile。
        // 取不到的那几项跳过、最后说一声，全都取不到才算失败。同一批里重名的（来自不同文件夹）加序号：
        // 拷进缓存目录时按名字落盘，不加序号会互相覆盖、发出去的是同一份。
        @JavascriptInterface public void shareFiles(String json) {
            final org.json.JSONArray arr;
            try { arr = new org.json.JSONArray(json == null ? "[]" : json); } catch (Exception e) { return; }
            if (arr.length() == 0) return;
            toastUi(L.t(MainActivity.this, "正在准备分享…", "Preparing to share…"));
            new Thread(() -> {
                final java.util.ArrayList<Uri> uris = new java.util.ArrayList<>();
                java.util.HashSet<String> used = new java.util.HashSet<>();
                String common = null;
                int failed = 0;
                for (int k = 0; k < arr.length(); k++) {
                    try {
                        org.json.JSONObject o = arr.getJSONObject(k);
                        String fname = sanitizeFileName(o.optString("name", "file"));
                        if (!used.add(fname.toLowerCase())) { fname = (k + 1) + "_" + fname; used.add(fname.toLowerCase()); }
                        String[] mo = new String[]{ mimeOf(fname) };
                        Uri uri = resolveContentUri(o.optString("url", ""), o.optString("rel", ""), fname, o.optBoolean("isLocal", false), mo);
                        if (uri == null) { failed++; continue; }
                        uris.add(uri);
                        String m = (mo[0] == null || mo[0].isEmpty()) ? "*/*" : mo[0];
                        common = common == null ? m : mergeMime(common, m);
                    } catch (Exception e) { failed++; }
                }
                if (uris.isEmpty()) { toastUi(L.t(MainActivity.this, "文件取不到，分享失败", "Couldn’t share: file not available")); return; }
                final String fMime = common == null ? "*/*" : common;
                final int fFailed = failed;
                runOnUiThread(() -> {
                    sendShareMany(uris, fMime);
                    if (fFailed > 0) Toast.makeText(MainActivity.this, L.t(MainActivity.this, "有 " + fFailed + " 项取不到，没有带上", fFailed + " item(s) couldn’t be included"), Toast.LENGTH_SHORT).show();
                });
            }).start();
        }

        // 「分享」文字：触屏选中文字后工具条里的「分享」（lib/selection/touch.js），走系统 ACTION_SEND 文本
        @JavascriptInterface public void shareText(String text) {
            if (text == null || text.isEmpty()) return;
            runOnUiThread(() -> {
                try {
                    Intent i = new Intent(Intent.ACTION_SEND);
                    i.setType("text/plain");
                    i.putExtra(Intent.EXTRA_TEXT, text);
                    Intent chooser = Intent.createChooser(i, L.t(MainActivity.this, "分享", "Share"));
                    chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(chooser);
                } catch (Exception e) { Toast.makeText(MainActivity.this, L.t(MainActivity.this, "分享失败", "Couldn’t share"), Toast.LENGTH_SHORT).show(); }
            });
        }
        /** 读屏（TalkBack 一类「触摸浏览」）开着没有：开着时页面不接管长按选字，交还系统的选择。 */
        @JavascriptInterface public boolean touchExploration() {
            try {
                android.view.accessibility.AccessibilityManager am = (android.view.accessibility.AccessibilityManager) getSystemService(ACCESSIBILITY_SERVICE);
                return am != null && am.isEnabled() && am.isTouchExplorationEnabled();
            } catch (Exception e) { return false; }
        }

        // —— 原生壁纸（nh/NativeWall）——
        /** 3 = 原生壁纸垫层 + 协作通览玻璃（nhCollab）；2 = 只有垫层；旧 apk 没有这个方法，网页照旧自己画壁纸 */
        @JavascriptInterface public int nhVersion() { return com.claudebridge.app.nh.NativeWall.supported() ? 3 : 0; }
        @JavascriptInterface public void nhSync(String json) {
            if (json == null || json.length() > 200_000 || !com.claudebridge.app.nh.NativeWall.supported()) return;
            runOnUiThread(() -> { com.claudebridge.app.nh.NativeWall w = nw(); if (w != null) w.sync(json); });
        }
        @JavascriptInterface public void nhActive(boolean on) {
            if (!com.claudebridge.app.nh.NativeWall.supported()) return;
            runOnUiThread(() -> { if (on || nw != null) { com.claudebridge.app.nh.NativeWall w = nw(); if (w != null) w.setActive(on); } });
        }
        @JavascriptInterface public void nhRun(boolean on) { runOnUiThread(() -> { if (nw != null) nw.setRunning(on); }); }
        @JavascriptInterface public void nhSlab(String json) { if (json != null && json.length() < 2000) runOnUiThread(() -> { if (nw != null) nw.slab(json); }); }
        @JavascriptInterface public void nhMorph(String json) { if (json != null && json.length() < 2000) runOnUiThread(() -> { if (nw != null) nw.morph(json); }); }
        /** 协作通览的玻璃：动画期间每帧一次，在这个线程解析、直接交给渲染线程（不绕 UI 线程） */
        @JavascriptInterface public void nhCollab(String json) {
            com.claudebridge.app.nh.NativeWall w = nw;
            if (json != null && json.length() < 200_000 && w != null) w.collab(json);
        }

        // —— 原生视频播放器（vp/）：接口约定 docs/native-video-player.md ——
        /** 1 = 有原生播放器（Android 7+ 都有）；旧 apk 没有这个方法，网页照旧自己播 */
        @JavascriptInterface public int nvVersion() { return 1; }
        /** 打开。参数先在这里过一遍（JSON 解不开 / 正开着就当场回 false，网页照旧自己播），真正的打开回 UI 线程做 */
        @JavascriptInterface public boolean nvOpen(String json) {
            if (json == null || json.length() > 4_000_000 || vpOpen()) return false;
            try { new org.json.JSONObject(json); } catch (Exception e) { return false; }
            final Object lock = new Object();
            final boolean[] res = { false, false };
            runOnUiThread(() -> { boolean ok = false; try { ok = vp().open(json); } catch (Exception e) { Log.w("BridgeVP", "open failed", e); } synchronized (lock) { res[0] = ok; res[1] = true; lock.notifyAll(); } });
            synchronized (lock) { long end = SystemClock.uptimeMillis() + 1500; while (!res[1]) { long w = end - SystemClock.uptimeMillis(); if (w <= 0) break; try { lock.wait(w); } catch (InterruptedException ie) { break; } } }
            return res[0];
        }
        @JavascriptInterface public void nvRect(String id, String json) { runOnUiThread(() -> { if (vp != null) vp.onRect(id, json); }); }
        @JavascriptInterface public void nvReply(String id, String json) { runOnUiThread(() -> { if (vp != null) vp.onReply(id, json); }); }
        @JavascriptInterface public void nvClose(String id) { runOnUiThread(() -> { if (vp != null) vp.closeFromWeb(id); }); }

        // —— 视频播放器桥（VideoPlayer.svelte）——
        // setOrientation('landscape')：转横屏 + 沉浸隐藏系统栏（manifest 已配 configChanges，
        // 转屏不会重建 activity/WebView）；'portrait'：竖片全屏——方向不锁，只沉浸隐藏系统栏；
        // 'auto'：交还系统自动 + 恢复系统栏。
        @JavascriptInterface public void setOrientation(String mode) {
            runOnUiThread(() -> {
                try {
                    boolean land = "landscape".equals(mode);
                    boolean immersive = land || "portrait".equals(mode);
                    setRequestedOrientation(land
                            ? android.content.pm.ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                            : android.content.pm.ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                    if (Build.VERSION.SDK_INT >= 30) {
                        WindowInsetsController c = getWindow().getInsetsController();
                        if (c != null) {
                            if (immersive) { c.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars()); c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE); }
                            else c.show(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                        }
                    } else {
                        getWindow().getDecorView().setSystemUiVisibility(immersive
                                ? (View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_STABLE)
                                : View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
                    }
                } catch (Exception ignored) {}
            });
        }
        /** 「扫一扫」镜头清单（PairScan 画 .6 / 1× / 3× 镜头钮用）：getCameraIdList 里每颗相机的朝向、等效焦距（35mm）、
            变焦比范围（Android 11+ CONTROL_ZOOM_RATIO_RANGE），逻辑多摄再列出它背后各物理镜头的等效焦距。
            WebView 的设备名是「camera2 <id>, facing back」，前端按 id 对上 enumerateDevices。只读、不开相机。 */
        @JavascriptInterface public String cameraLenses() {
            org.json.JSONArray out = new org.json.JSONArray();
            try {
                android.hardware.camera2.CameraManager cm = (android.hardware.camera2.CameraManager) getSystemService(CAMERA_SERVICE);
                for (String id : cm.getCameraIdList()) {
                    android.hardware.camera2.CameraCharacteristics c = cm.getCameraCharacteristics(id);
                    org.json.JSONObject o = lensInfo(c);
                    o.put("id", id);
                    if (Build.VERSION.SDK_INT >= 28) {
                        org.json.JSONArray phys = new org.json.JSONArray();
                        for (String pid : c.getPhysicalCameraIds()) {
                            try { org.json.JSONObject p = lensInfo(cm.getCameraCharacteristics(pid)); p.put("id", pid); phys.put(p); } catch (Exception ignored) {}
                        }
                        if (phys.length() > 0) o.put("physical", phys);
                    }
                    out.put(o);
                }
            } catch (Throwable ignored) {}
            return out.toString();
        }
        private org.json.JSONObject lensInfo(android.hardware.camera2.CameraCharacteristics c) throws org.json.JSONException {
            org.json.JSONObject o = new org.json.JSONObject();
            Integer f = c.get(android.hardware.camera2.CameraCharacteristics.LENS_FACING);
            o.put("facing", f == null ? "external" : f == android.hardware.camera2.CameraCharacteristics.LENS_FACING_FRONT ? "front" : f == android.hardware.camera2.CameraCharacteristics.LENS_FACING_BACK ? "back" : "external");
            float[] fl = c.get(android.hardware.camera2.CameraCharacteristics.LENS_INFO_AVAILABLE_FOCAL_LENGTHS);
            android.util.SizeF ss = c.get(android.hardware.camera2.CameraCharacteristics.SENSOR_INFO_PHYSICAL_SIZE);
            if (fl != null && fl.length > 0 && ss != null) {
                double diag = Math.hypot(ss.getWidth(), ss.getHeight());
                if (diag > 0) o.put("eq", Math.round(fl[0] * 43.27 / diag * 10) / 10.0);
            }
            if (Build.VERSION.SDK_INT >= 30) {
                android.util.Range<Float> zr = c.get(android.hardware.camera2.CameraCharacteristics.CONTROL_ZOOM_RATIO_RANGE);
                if (zr != null) { o.put("zmin", (double) zr.getLower()); o.put("zmax", (double) zr.getUpper()); }
            }
            return o;
        }
        /** 相机运行时权限是否已给（PairScan 判断 getUserMedia 被拒是「没给相机」还是「变焦能力没给」）。 */
        @JavascriptInterface public boolean cameraGranted() {
            return checkSelfPermission(android.Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED;
        }
        /** 麦克风运行时权限是否已给（Antigravity 原生语音输入诊断用）。 */
        @JavascriptInterface public boolean micGranted() {
            return checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        }
        // haptic('text'|'done'|'error'|'heavy'|'click'|'tick')：text 是流式吐字的
        // 极轻脉冲，done 是克制的双段收尾；其余沿用系统预置触觉。
        @JavascriptInterface public void haptic(String kind) {
            try {
                android.os.Vibrator v;
                if (Build.VERSION.SDK_INT >= 31) {
                    android.os.VibratorManager vm = (android.os.VibratorManager) getSystemService(VIBRATOR_MANAGER_SERVICE);
                    v = vm == null ? null : vm.getDefaultVibrator();
                } else {
                    v = (android.os.Vibrator) getSystemService(VIBRATOR_SERVICE);
                }
                if (v == null) return;
                if ("text".equals(kind)) {
                    if (Build.VERSION.SDK_INT >= 26) v.vibrate(android.os.VibrationEffect.createOneShot(4, 38));
                    else v.vibrate(4);
                } else if ("done".equals(kind)) {
                    if (Build.VERSION.SDK_INT >= 26) {
                        v.vibrate(android.os.VibrationEffect.createWaveform(
                                new long[]{0, 9, 34, 13}, new int[]{0, 82, 0, 142}, -1));
                    } else v.vibrate(new long[]{0, 9, 34, 13}, -1);
                } else if (Build.VERSION.SDK_INT >= 29) {
                    int e = "heavy".equals(kind) ? android.os.VibrationEffect.EFFECT_HEAVY_CLICK
                          : "error".equals(kind) ? android.os.VibrationEffect.EFFECT_DOUBLE_CLICK
                          : "tick".equals(kind) ? android.os.VibrationEffect.EFFECT_TICK
                          : android.os.VibrationEffect.EFFECT_CLICK;
                    v.vibrate(android.os.VibrationEffect.createPredefined(e));
                } else if (Build.VERSION.SDK_INT >= 26) {
                    v.vibrate(android.os.VibrationEffect.createOneShot(
                            "heavy".equals(kind) || "error".equals(kind) ? 28 : "tick".equals(kind) ? 10 : 16, 255));
                } else {
                    v.vibrate("heavy".equals(kind) || "error".equals(kind) ? 28 : 16);
                }
            } catch (Exception ignored) {}
        }

        @JavascriptInterface public int appVersionCode() {
            try { return getPackageManager().getPackageInfo(getPackageName(), 0).versionCode; } catch (Exception e) { return 0; }
        }
        @JavascriptInterface public void startUpdate(String url) {
            runOnUiThread(() -> {
                try {
                    DownloadManager dm = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
                    DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
                    req.setMimeType("application/vnd.android.package-archive");
                    req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                    req.setDestinationInExternalFilesDir(MainActivity.this, Environment.DIRECTORY_DOWNLOADS, "ClaudeBridge-update.apk");
                    dlId = dm.enqueue(req);
                } catch (Exception e) { dlId = -2; }
            });
        }
        /** —— 自动静默更新三件套 ——
            autoFetchUpdate：后台静默下载新 apk（无通知、不自动弹安装器）；
            updateState：查询状态 none/downloading/ready（dlId 持久化在 SharedPreferences，
                         进程被杀/重启后仍能接上——DownloadManager 任务系统级存活）；
            installPending：用户点「一键更新」时拉起系统安装器。 */
        // sha256：服务端 /api/app/version 给的包哈希，装前校验（空串=旧服务端，跳过校验）。
        // 壳和前端同包发布（前端打在 apk assets 里），签名变更无新旧交叉调用问题。
        @JavascriptInterface public void autoFetchUpdate(String url, int code, String sha256) {
            runOnUiThread(() -> {
                try {
                    DownloadManager dm = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
                    long oldId = sp.getLong("upd_id", -1);
                    int oldCode = sp.getInt("upd_code", 0);
                    if (oldId >= 0 && oldCode == code) {
                        int st = queryDlStatus(dm, oldId);
                        if (st == DownloadManager.STATUS_SUCCESSFUL || st == DownloadManager.STATUS_RUNNING
                                || st == DownloadManager.STATUS_PENDING) return;   // 同版本已在途/已就绪
                    }
                    if (oldId >= 0) { try { dm.remove(oldId); } catch (Exception ignored) {} }
                    DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
                    req.setMimeType("application/vnd.android.package-archive");
                    req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_HIDDEN);  // 静默
                    req.setDestinationInExternalFilesDir(MainActivity.this, Environment.DIRECTORY_DOWNLOADS,
                            "ClaudeBridge-update-" + code + ".apk");
                    long id = dm.enqueue(req);
                    sp.edit().putLong("upd_id", id).putInt("upd_code", code)
                             .putString("upd_sha", sha256 == null ? "" : sha256).apply();
                } catch (Exception ignored) {}
            });
        }

        private int queryDlStatus(DownloadManager dm, long id) {
            Cursor c = null;
            try {
                c = dm.query(new DownloadManager.Query().setFilterById(id));
                if (c == null || !c.moveToFirst()) return -1;
                return c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
            } catch (Exception e) { return -1; }
            finally { if (c != null) c.close(); }
        }

        @JavascriptInterface public String updateState() {
            try {
                long id = sp.getLong("upd_id", -1);
                int code = sp.getInt("upd_code", 0);
                if (id < 0) return "{\"state\":\"none\"}";
                DownloadManager dm = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
                Cursor c = dm.query(new DownloadManager.Query().setFilterById(id));
                if (c == null || !c.moveToFirst()) { if (c != null) c.close(); return "{\"state\":\"none\"}"; }
                int status = c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
                long down = c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR));
                long tot = c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES));
                c.close();
                if (status == DownloadManager.STATUS_SUCCESSFUL) return "{\"state\":\"ready\",\"code\":" + code + "}";
                if (status == DownloadManager.STATUS_FAILED) return "{\"state\":\"none\"}";
                int pct = tot > 0 ? (int) (down * 100 / tot) : 0;
                return "{\"state\":\"downloading\",\"pct\":" + pct + ",\"code\":" + code + "}";
            } catch (Exception e) { return "{\"state\":\"none\"}"; }
        }

        @JavascriptInterface public void installPending() {
            try {
                long id = sp.getLong("upd_id", -1);
                if (id >= 0) install(id, sp.getString("upd_sha", ""));
            } catch (Exception ignored) {}
        }

        /** 上次被拒装的那一版（签名 / 包名和已装的 App 不同：别的发行渠道或自己编译的）：{"code":N,"reason":"signature"|"package"}；
            没有、或已过 7 天回 "null"。前端（lib/appUpdate.js updateBlocked）据此不自动重下这一版，设置里写明原因。 */
        @JavascriptInterface public String updateBlocked() {
            try {
                int c = sp.getInt("upd_block_code", 0);
                if (c <= 0) return "null";
                long at = sp.getLong("upd_block_at", 0);
                if (at > 0 && System.currentTimeMillis() - at > 7L * 24 * 3600 * 1000) {
                    sp.edit().remove("upd_block_code").remove("upd_block_reason").remove("upd_block_at").apply();
                    return "null";
                }
                String reason = "package".equals(sp.getString("upd_block_reason", "")) ? "package" : "signature";
                return "{\"code\":" + c + ",\"reason\":\"" + reason + "\"}";
            } catch (Exception e) { return "null"; }
        }

        /** 离线壳探活拿状态码（S1-1，前端 lib/server.js nativeStatus）：页面跨源 fetch 拿不到 Cloudflare 530 / cloudflared 502 这类
            错误页的状态码（错误页不带 CORS 头，fetch 直接失败），原生请求不受 CORS 限制。只认 http(s) 的 …/healthz，
            不带任何凭据、不跟重定向；异步，结果经 window.__bridgeProbeDone(id, status) 回给页面（0 = 网络层失败 / 超时）。 */
        @JavascriptInterface public void probeStatus(final String id, final String url, final int timeoutMs) {
            final String u = url == null ? "" : url;
            final String js0 = "try{window.__bridgeProbeDone&&window.__bridgeProbeDone(" + jsonEscape(id == null ? "" : id) + ",";
            boolean okUrl = (u.startsWith("http://") || u.startsWith("https://")) && u.endsWith("/healthz") && u.length() < 512;
            if (!okUrl) { if (web != null) web.post(() -> web.evaluateJavascript(js0 + "0)}catch(e){}", null)); return; }
            new Thread(() -> {
                int status = 0;
                java.net.HttpURLConnection c = null;
                try {
                    c = (java.net.HttpURLConnection) new java.net.URL(u).openConnection();
                    int t = Math.max(500, Math.min(timeoutMs, 10000));
                    c.setConnectTimeout(t);
                    c.setReadTimeout(t);
                    c.setInstanceFollowRedirects(false);
                    c.setUseCaches(false);
                    c.setRequestMethod("GET");
                    status = c.getResponseCode();
                } catch (Exception ignored) { status = 0; }
                finally { if (c != null) { try { c.disconnect(); } catch (Exception ignored) {} } }
                final String js = js0 + status + ")}catch(e){}";
                if (web != null) web.post(() -> web.evaluateJavascript(js, null));
            }, "bridge-probe").start();
        }

        /** edge-to-edge 下系统栏图标明暗：亮主题深图标(light=true)、暗主题白图标。
            前端 setTheme / boot 时调用。API <30 未做沉浸式，无需切换。 */
        @JavascriptInterface public void setLightSystemBars(boolean light) {
            if (Build.VERSION.SDK_INT < 30) return;
            runOnUiThread(() -> {
                try {
                    WindowInsetsController c = getWindow().getInsetsController();
                    if (c == null) return;
                    int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                             | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                    c.setSystemBarsAppearance(light ? mask : 0, mask);
                } catch (Exception ignored) {}
            });
        }

        /** 开机入场：系统启动画面上月桥标记每个 108 网格单位多少 dp（= 网页 css px）。网页问得比启动画面交过来早，
            先按系统尺寸算；交过来量出来不一样时再经 __bootMarkFix 改（见启动画面退场监听）。 */
        @JavascriptInterface public float splashMarkUnit() {
            if (Build.VERSION.SDK_INT < 31) return 0f;   // 没有系统启动画面：网页按自己的大小画
            if (splashUnitSent <= 0) splashUnitSent = splashUnitFor(splashIconDpGuess());
            return splashUnitSent;
        }

        /** 开机入场：网页首帧（与启动画面同一个画面）已经画出来，可以撤掉启动画面了 */
        @JavascriptInterface public void bootPainted() {
            runOnUiThread(() -> { pagePainted = true; if (splashView != null) releaseSplashWhenDrawn(); });
        }

        /** 开机入场：镜头穿过门洞那一拍的轻触感（系统关了触感就不震） */
        /** 系统返回手势的排除区（前端 lib/backGestureExclusion.js）：贴着屏幕边缘的可拖控件（Claude 页的侧栏把手）所在的
            那一小块，在这里起手的滑动交还给页面，不触发侧滑返回。坐标是 WebView 自己的像素（网页按 devicePixelRatio 换算好），
            右不大于左或下不大于上 = 清掉。系统每条边只认累计 200dp 高，所以网页只报控件本身，控件不在场就清。Android 10 起才有。 */
        @JavascriptInterface public void setGestureExclusion(int l, int t, int r, int b) {
            if (Build.VERSION.SDK_INT < 29) return;
            runOnUiThread(() -> {
                try {
                    if (web == null) return;
                    java.util.List<android.graphics.Rect> rects = new java.util.ArrayList<>();
                    if (r > l && b > t) rects.add(new android.graphics.Rect(l, t, r, b));
                    web.setSystemGestureExclusionRects(rects);
                } catch (Exception ignored) {}
            });
        }

        @JavascriptInterface public void hapticTick() {
            runOnUiThread(() -> { try { if (web != null) web.performHapticFeedback(android.view.HapticFeedbackConstants.CLOCK_TICK); } catch (Exception ignored) {} });
        }

        /** 隐藏/恢复系统状态栏：助手球展开输入/回复大窗口时隐藏，让球+卡片接管更干净；回休眠恢复。 */
        @JavascriptInterface public void setStatusBarHidden(boolean hidden) {
            if (Build.VERSION.SDK_INT < 30) return;
            runOnUiThread(() -> {
                try {
                    WindowInsetsController c = getWindow().getInsetsController();
                    if (c == null) return;
                    if (hidden) {
                        c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                        c.hide(WindowInsets.Type.statusBars());
                    } else {
                        c.show(WindowInsets.Type.statusBars());
                    }
                } catch (Exception ignored) {}
            });
        }

        /** 统一发通知。channel=bridge_done(响铃,一次性) / bridge_agent(静默,常驻进度)。
            ongoing=true → 常驻+不可划掉+转圈进度条；false → 可点掉、响铃一次。命名避开 Object.notify()。 */
        private void postNotif(String channel, int id, String title, String text, boolean ongoing) {
            try {
                if (Build.VERSION.SDK_INT >= 33
                        && checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return;
                Intent it = new Intent(MainActivity.this, MainActivity.class);
                // CLEAR_TOP：插件页压在主界面上面时光靠 SINGLE_TOP 不生效（主界面不在栈顶），会再建一个主界面；
                // 两个一起用是把上面的收掉、复用现有主界面（走 onNewIntent，不重建）
                it.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
                PendingIntent pi = PendingIntent.getActivity(MainActivity.this, 0, it,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                Notification.Builder b = Build.VERSION.SDK_INT >= 26
                        ? new Notification.Builder(MainActivity.this, channel)
                        : new Notification.Builder(MainActivity.this);
                // smallIcon 必须是单色 alpha 图：用 bridge 月桥标记的通知栏版（res/drawable/ic_stat_bridge.xml）。
                b.setSmallIcon(R.drawable.ic_stat_bridge)
                 .setContentTitle(title == null || title.isEmpty() ? "The Bridge" : title)
                 .setContentText(text == null ? "" : text)
                 .setContentIntent(pi);
                if (ongoing) {
                    b.setOngoing(true).setOnlyAlertOnce(true).setProgress(0, 0, true);   // 转圈进度、静默更新
                    if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_LOW);
                } else {
                    b.setAutoCancel(true);
                    if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_DEFAULT);
                }
                ((NotificationManager) getSystemService(NOTIFICATION_SERVICE)).notify(id, b.build());
            } catch (Exception ignored) {}
        }
        private void cancelAgent() {
            try { ((NotificationManager) getSystemService(NOTIFICATION_SERVICE)).cancel(AGENT_NOTIF_ID); } catch (Exception ignored) {}
        }

        /** 任务完成系统通知（锁屏/后台可见，响铃一次）。前端只在 document.hidden 时调用（前台用
            主页小人举旗提醒，不弹系统通知）。 */
        @JavascriptInterface public void showNotification(String title, String text) {
            postNotif("bridge_done", (int) (System.currentTimeMillis() % 100000), title, text, false);
        }
        /** agent 进度快照：常驻静默通知，前端在一轮开始/回复中反复调用更新（同一 id 替换，不堆叠）。 */
        @JavascriptInterface public void agentProgress(String title, String text) {
            postNotif("bridge_agent", AGENT_NOTIF_ID, title, text, true);
        }
        /** 一轮结束：清掉常驻进度，再弹一条可点掉的完成提醒（响铃一次）。 */
        @JavascriptInterface public void agentDone(String title, String text) {
            cancelAgent();
            postNotif("bridge_done", (int) (System.currentTimeMillis() % 100000), title, text, false);
        }
        /** 仅清掉常驻进度（用户在前台看着、或主动停止时调）。 */
        @JavascriptInterface public void agentClear() { cancelAgent(); }

        /** 启动原生前台服务跟踪「当前 Claude 轮」：后台/锁屏/活动被杀也能跑完弹完成。
            前端在 send()（前台）时调，避开 Android 12+ 后台启动前台服务的限制。 */
        @JavascriptInterface public void startAgentWatch() {
            try {
                Intent i = new Intent(MainActivity.this, AgentService.class);
                if (Build.VERSION.SDK_INT >= 26) startForegroundService(i); else startService(i);
            } catch (Exception ignored) {}
        }
        /** 前台收尾时停服（不重复弹完成；后台时 JS 已冻结，由服务自行收尾发完成）。 */
        @JavascriptInterface public void stopAgentWatch() {
            try { startService(new Intent(MainActivity.this, AgentService.class).setAction("stop")); } catch (Exception ignored) {}
        }

        /** P8：dimensio 的原生通知跟踪。网页发起一轮时（此刻在前台）调；服务自己轮询 /api/harness/pending，
            App 退后台 / 锁屏也能在「等你批准 / 回答 / 审计划」与「跑完了」时通知。 */
        @JavascriptInterface public void startHarnessWatch() {
            try {
                Intent i = new Intent(MainActivity.this, HarnessWatchService.class);
                if (Build.VERSION.SDK_INT >= 26) startForegroundService(i); else startService(i);
            } catch (Exception ignored) {}
        }
        /** 原生跟踪在跑时，网页就不自己发系统通知（同一件事不响两次）。 */
        @JavascriptInterface public boolean isHarnessWatching() { return HarnessWatchService.watching; }

        /** —— 手机操控（Phone Control）启停 —— 设置页「手机操控」开关调。
            startPhoneControl 拉起常驻前台服务（长轮询 PC 命令通道，后台/锁屏/切 app 都在跑）；
            前端在用户打开开关那一刻（此刻在前台）调，避开 Android 12+ 后台启服限制。 */
        @JavascriptInterface public void startPhoneControl() {
            try {
                // 先起前台服务（此刻 Activity 在前台、FGS 启动判定最稳），再请求权限——避免权限弹窗
                // 把 Activity 顶成非前台、连累 Android 14 的 dataSync FGS 启动被拒。
                Intent i = new Intent(MainActivity.this, PhoneControlService.class);
                if (Build.VERSION.SDK_INT >= 26) startForegroundService(i); else startService(i);
                // Tier 2 直发短信/拨号需运行时权限（用户可拒；服务用到时再报错提示）。
                java.util.ArrayList<String> need = new java.util.ArrayList<>();
                if (checkSelfPermission(android.Manifest.permission.SEND_SMS) != PackageManager.PERMISSION_GRANTED) need.add(android.Manifest.permission.SEND_SMS);
                if (checkSelfPermission(android.Manifest.permission.CALL_PHONE) != PackageManager.PERMISSION_GRANTED) need.add(android.Manifest.permission.CALL_PHONE);
                if (!need.isEmpty()) requestPermissions(need.toArray(new String[0]), 1005);
            } catch (Exception ignored) {}
        }
        /** 是否已豁免电池优化（国产 ROM 必须，否则前台服务+无障碍会被省电杀掉→「无法正常工作」）。 */
        @JavascriptInterface public boolean isIgnoringBattery() {
            try {
                android.os.PowerManager pm = (android.os.PowerManager) getSystemService(POWER_SERVICE);
                return pm != null && pm.isIgnoringBatteryOptimizations(getPackageName());
            } catch (Exception e) { return false; }
        }
        /** 弹系统「忽略电池优化」请求（直接针对本 app）。 */
        @JavascriptInterface public void requestIgnoreBattery() {
            runOnUiThread(() -> {
                try { startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName()))); }
                catch (Exception e) {
                    try { startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)); }
                    catch (Exception e2) { Toast.makeText(MainActivity.this, L.t(MainActivity.this, "打不开电池优化设置", "Couldn’t open battery optimization settings"), Toast.LENGTH_SHORT).show(); }
                }
            });
        }
        /** 跳「应用信息」页：国产 ROM 的「自启动 / 允许后台活动」开关通常在这里（无法可靠深链）。 */
        // —— 会话消息通知（MsgNotify；网页 lib/notices.svelte.js）——
        /** 页面已在后台时收到的一条（服务端 notices 条目 JSON）：按会话弹、按设置响铃振动。 */
        @JavascriptInterface public boolean postSessionNotice(String json) { return MsgNotify.postFromJs(MainActivity.this, json); }
        /** 这个会话的通知收掉（人正看着它）。 */
        @JavascriptInterface public void clearSessionNotice(String sid) { MsgNotify.clear(MainActivity.this, sid); }
        /** App 在前台、横幅已经出了：只按设置 + 铃声模式 + 免打扰放提示音 / 振动。 */
        @JavascriptInterface public void noticeAlert(String kind) { MsgNotify.alert(MainActivity.this, kind, null); }
        /** 设置页试听：tone ∈ chime/ding/drop/pop/system/custom（custom 带 uri）。不看铃声模式（人在点）。 */
        @JavascriptInterface public void previewNoticeTone(String tone, String uri) { MsgNotify.playTone(MainActivity.this, tone, uri); }
        @JavascriptInterface public void previewNoticeVibe(String vibe) { MsgNotify.vibrate(MainActivity.this, vibe); }
        /** 系统铃声选择器（结果回调 window.__bridgeTonePicked({uri,name})）。 */
        @JavascriptInterface public void pickNoticeTone(String current) {
            runOnUiThread(() -> {
                try {
                    Intent it = new Intent(android.media.RingtoneManager.ACTION_RINGTONE_PICKER);
                    it.putExtra(android.media.RingtoneManager.EXTRA_RINGTONE_TYPE, android.media.RingtoneManager.TYPE_NOTIFICATION);
                    it.putExtra(android.media.RingtoneManager.EXTRA_RINGTONE_SHOW_SILENT, false);
                    it.putExtra(android.media.RingtoneManager.EXTRA_RINGTONE_SHOW_DEFAULT, false);
                    it.putExtra(android.media.RingtoneManager.EXTRA_RINGTONE_TITLE, L.t(MainActivity.this, "提示音", "Sound"));
                    if (current != null && !current.isEmpty()) it.putExtra(android.media.RingtoneManager.EXTRA_RINGTONE_EXISTING_URI, Uri.parse(current));
                    startActivityForResult(it, TONE_PICK);
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this, L.t(MainActivity.this, "这台手机打不开铃声选择", "Couldn’t open the sound picker on this phone"), Toast.LENGTH_SHORT).show();
                }
            });
        }
        /** 系统里本 App 的通知设置页（横幅 / 锁屏 / 角标在系统那边管）。 */
        @JavascriptInterface public void openNotificationSettings() {
            try {
                Intent it;
                if (Build.VERSION.SDK_INT >= 26) it = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
                else it = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName()));
                startActivity(it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            } catch (Exception e) { Toast.makeText(MainActivity.this, L.t(MainActivity.this, "打不开通知设置", "Couldn’t open notification settings"), Toast.LENGTH_SHORT).show(); }
        }
        /** 点通知冷启动时记下的会话（取一次即清）。 */
        @JavascriptInterface public String takeOpenSession() { String s = pendingOpenSession; pendingOpenSession = null; return s; }

        @JavascriptInterface public void openAppDetails() {
            try { startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName())).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); }
            catch (Exception e) { Toast.makeText(MainActivity.this, L.t(MainActivity.this, "打不开应用信息", "Couldn’t open App info"), Toast.LENGTH_SHORT).show(); }
        }
        @JavascriptInterface public void stopPhoneControl() {
            try { startService(new Intent(MainActivity.this, PhoneControlService.class).setAction("stop")); } catch (Exception ignored) {}
        }
        /** 服务是否在跑：内存标志优先，SharedPreferences 标志兜底（进程刚重建、静态位还没置时）。 */
        @JavascriptInterface public boolean isPhoneControlRunning() {
            return PhoneControlService.RUNNING || sp.getBoolean("phoneControlOn", false);
        }
        /** Tier 3 读屏/点按需无障碍：是否已在系统设置里打开本 app 的无障碍服务。 */
        @JavascriptInterface public boolean isAccessibilityEnabled() {
            try {
                String flat = Settings.Secure.getString(getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
                if (flat == null || flat.isEmpty()) return false;
                String pkg = getPackageName();
                // 系统里登记成 "包名/完整类名" 或 "包名/.BridgeAccessibilityService"。按类名比，别拿包名拼类名：
                // 带包名后缀的包（com.claudebridge.app.dev）类还在 com.claudebridge.app 下，拼出来对不上
                return flat.contains(pkg + "/" + BridgeAccessibilityService.class.getName())
                        || flat.contains(pkg + "/.BridgeAccessibilityService");
            } catch (Exception e) { return false; }
        }
        /** 跳系统「无障碍」设置页，让用户手动打开 The Bridge 的服务。 */
        @JavascriptInterface public void openAccessibilitySettings() {
            try { startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); }
            catch (Exception e) { Toast.makeText(MainActivity.this, L.t(MainActivity.this, "打不开无障碍设置", "Couldn’t open Accessibility settings"), Toast.LENGTH_SHORT).show(); }
        }

        // —— Bridge 隐形输入法（手机操控文本注入）：commitText 一步注入任意 app，治微信等无障碍写不进去 ——
        /** Bridge 输入法是否已在系统设置里启用（出现在已启用输入法列表）。 */
        @JavascriptInterface public boolean isBridgeImeEnabled() {
            try {
                android.view.inputmethod.InputMethodManager imm = (android.view.inputmethod.InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
                if (imm == null) return false;
                String pkg = getPackageName();
                for (android.view.inputmethod.InputMethodInfo info : imm.getEnabledInputMethodList()) {
                    if (pkg.equals(info.getPackageName())) return true;
                }
                return false;
            } catch (Exception e) { return false; }
        }
        /** Bridge 输入法是否是当前默认输入法（#164 需用户手动设默认来验证注入；#165 改无障碍自动切）。 */
        @JavascriptInterface public boolean isBridgeImeDefault() {
            try {
                String cur = Settings.Secure.getString(getContentResolver(), Settings.Secure.DEFAULT_INPUT_METHOD);
                return cur != null && cur.startsWith(getPackageName() + "/");
            } catch (Exception e) { return false; }
        }
        /** 跳系统「语言和输入法」设置，让用户启用 Bridge 输入法（启用是设默认的前提）。 */
        @JavascriptInterface public void openImeSettings() {
            try { startActivity(new Intent(Settings.ACTION_INPUT_METHOD_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); }
            catch (Exception e) { Toast.makeText(MainActivity.this, L.t(MainActivity.this, "打不开输入法设置", "Couldn’t open keyboard settings"), Toast.LENGTH_SHORT).show(); }
        }
        /** 弹「选择输入法」切换器，让用户把当前输入法切成 Bridge（#164 手动验证用；#165 改无障碍自动切）。 */
        @JavascriptInterface public void showImePicker() {
            try {
                android.view.inputmethod.InputMethodManager imm = (android.view.inputmethod.InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
                if (imm != null) imm.showInputMethodPicker();
            } catch (Exception ignored) {}
        }

        // —— 悬浮外壳（Phase E）：纯黑胶囊浮在其它应用上层。需「显示在其它应用上层」特殊权限 ——
        /** 是否已授「显示在其它应用上层」。 */
        @JavascriptInterface public boolean hasOverlayPermission() {
            return Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(MainActivity.this);
        }
        /** 跳系统「显示在其它应用上层」设置页授予；onResume 回来复查并自动挂起悬浮球。 */
        @JavascriptInterface public void requestOverlayPermission() {
            runOnUiThread(() -> {
                if (Build.VERSION.SDK_INT >= 23 && !Settings.canDrawOverlays(MainActivity.this)) {
                    pendingOverlay = true;
                    try { startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + getPackageName())).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); }
                    catch (Exception e) {
                        try { startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); }
                        catch (Exception e2) { Toast.makeText(MainActivity.this, L.t(MainActivity.this, "打不开悬浮窗权限设置", "Couldn’t open “Display over other apps” settings"), Toast.LENGTH_SHORT).show(); }
                    }
                }
            });
        }
        /** 开启悬浮外壳：已授权→拉起前台服务挂悬浮窗；未授权→先去授权（授后 onResume 自动挂起）。
            前端在用户打开开关那一刻（此刻在前台）调，避开 Android 12+ 后台启服限制。 */
        @JavascriptInterface public void startFloatingShell() {
            runOnUiThread(() -> {
                if (Build.VERSION.SDK_INT >= 23 && !Settings.canDrawOverlays(MainActivity.this)) { requestOverlayPermission(); return; }
                try {
                    Intent i = new Intent(MainActivity.this, FloatingShellService.class);
                    if (Build.VERSION.SDK_INT >= 26) startForegroundService(i); else startService(i);
                } catch (Exception ignored) {}
            });
        }
        @JavascriptInterface public void stopFloatingShell() {
            try { startService(new Intent(MainActivity.this, FloatingShellService.class).setAction("stop")); } catch (Exception ignored) {}
        }
        @JavascriptInterface public boolean isFloatingShellRunning() {
            return FloatingShellService.RUNNING || sp.getBoolean("floatShellOn", false);
        }

        // —— 胶囊挂载 Claude（维护者内部的胶囊挂载方案）：前端拖菊花进判定区松手时调，把 Claude 挂进悬浮胶囊 ——
        /** 挂载：configJson = {kind:'new'|'continue', sessionId?, model?, effort?}。new 从 greeting 当前 model/effort；
            continue 带被拖那条对话的 sessionId（续连侧车记忆）。 */
        @JavascriptInterface public void mountClaude(String configJson) {
            try {
                org.json.JSONObject o = new org.json.JSONObject(configJson == null ? "{}" : configJson);
                String kind = o.optString("kind", "new");
                String sessionId = o.isNull("sessionId") ? null : o.optString("sessionId", null);
                String model = o.isNull("model") ? null : o.optString("model", null);
                String effort = o.isNull("effort") ? null : o.optString("effort", null);
                FloatingShellService.mountClaude(kind, sessionId, model, effort);
            } catch (Exception ignored) {}
        }
        /** 卸载回空壳（连点5次胶囊也会触发；前端可主动调）。 */
        @JavascriptInterface public void unmountClaude() { FloatingShellService.unmount(); }
        /** 拖菊花进/出判定区提示：胶囊变大（吸纳预备）+ 进区震动。inZone=true 进区、false 离开。 */
        @JavascriptInterface public void capsuleDropHint(boolean inZone) { FloatingShellService.capsuleDropHint(inZone); }
        /** 挖孔几何（屏幕 raw px，含三星竖条原样）给前端算判定区。返回 {"x","y","w","h"} 或 {}（无挖孔/未采到）。 */
        @JavascriptInterface public String getCutout() {
            int x = sp.getInt("cutout_px_x", -1), y = sp.getInt("cutout_px_y", -1),
                w = sp.getInt("cutout_px_w", -1), h = sp.getInt("cutout_px_h", -1);
            if (w <= 0) return "{}";
            return "{\"x\":" + x + ",\"y\":" + y + ",\"w\":" + w + ",\"h\":" + h + "}";
        }
        /** 挖孔定位诊断包（设置页「挖孔定位诊断」叠层用）：SP 缓存(raw px+采集时窗口尺寸) + 当前窗口/密度 +
            悬浮壳此刻实际在用的几何(来源 live/cache/default、窗口原点偏移)。全 raw px，前端除 dpr 自行换算。 */
        @JavascriptInterface public String getCutoutDebug() {
            int x = sp.getInt("cutout_px_x", -1), y = sp.getInt("cutout_px_y", -1),
                w = sp.getInt("cutout_px_w", -1), h = sp.getInt("cutout_px_h", -1),
                sw = sp.getInt("cutout_px_sw", -1), sh = sp.getInt("cutout_px_sh", -1);
            String cache = w > 0
                    ? "{\"x\":" + x + ",\"y\":" + y + ",\"w\":" + w + ",\"h\":" + h + ",\"sw\":" + sw + ",\"sh\":" + sh + "}"
                    : "null";
            int cw, chh;
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Rect wb = getWindowManager().getCurrentWindowMetrics().getBounds();
                cw = wb.width(); chh = wb.height();
            } else {
                android.util.DisplayMetrics dm = getResources().getDisplayMetrics();
                cw = dm.widthPixels; chh = dm.heightPixels;
            }
            return "{\"cache\":" + cache
                    + ",\"screen\":{\"w\":" + cw + ",\"h\":" + chh + "}"
                    + ",\"density\":" + getResources().getDisplayMetrics().density
                    + ",\"cal\":" + getCutoutCal()
                    + ",\"shell\":" + FloatingShellService.debugJson() + "}";
        }
        /** 挖孔手动校准差值（raw px，相对还原真圆：dx/dy=圆心平移、ds=直径增减）。未校准全 0。 */
        @JavascriptInterface public String getCutoutCal() {
            return "{\"dx\":" + sp.getInt("cutout_cal_dx", 0) + ",\"dy\":" + sp.getInt("cutout_cal_dy", 0)
                    + ",\"ds\":" + sp.getInt("cutout_cal_ds", 0) + "}";
        }
        /** 存挖孔校准（设置页「校准挖孔位置」保存时调）并让悬浮胶囊即时按新差值挪位。 */
        @JavascriptInterface public void setCutoutCal(int dx, int dy, int ds) {
            sp.edit().putInt("cutout_cal_dx", dx).putInt("cutout_cal_dy", dy).putInt("cutout_cal_ds", ds).apply();
            FloatingShellService.refreshCutoutCal();
        }

        @JavascriptInterface public int updateProgress() {
            if (dlId < 0) return (int) dlId;
            try {
                DownloadManager dm = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
                Cursor c = dm.query(new DownloadManager.Query().setFilterById(dlId));
                if (c == null || !c.moveToFirst()) { if (c != null) c.close(); return 0; }
                int status = c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
                int pct;
                if (status == DownloadManager.STATUS_SUCCESSFUL) { pct = 100; long id = dlId; dlId = -1; install(id, null); }
                else if (status == DownloadManager.STATUS_FAILED) { pct = -2; dlId = -1; }
                else {
                    long down = c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR));
                    long tot  = c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES));
                    pct = tot > 0 ? (int) (down * 100 / tot) : 0;
                }
                c.close();
                return pct;
            } catch (Exception e) { return -2; }
        }
    }

    // P8：App 在前台（用户看着屏幕）时，dimensio 的原生跟踪服务不发通知——网页自己会提示，卡片就在眼前。
    static volatile boolean inForeground = false;

    @Override
    protected void onPause() {
        super.onPause();
        inForeground = false;
        if (nw != null) nw.onPause();
        if (scanCam != null) scanCam.pause();   // 相机让出来（切后台、选相册图），回来 onResume 再开
        // 把 cookie 落盘，免得划掉 app（进程被杀）时丢登录。
        CookieManager.getInstance().flush();
    }

    @Override
    protected void onResume() {
        super.onResume();
        inForeground = true;
        syncPipAuto();
        if (nw != null) nw.onResume();
        if (scanCam != null) scanCam.resume();
        // 从「所有文件访问」系统设置返回：若已授权，加「整机」位置并回调前端刷新。
        if (pendingAllFiles && Build.VERSION.SDK_INT >= 30 && Environment.isExternalStorageManager()) {
            pendingAllFiles = false;
            addAllRoot(getSharedPreferences("bridge", MODE_PRIVATE));
            notifyLocalRoot();
        }
        // 从「显示在其它应用上层」系统设置返回：若已授权，自动把悬浮外壳挂起来（用户刚为它授的权），并通知前端刷新开关。
        if (pendingOverlay && Build.VERSION.SDK_INT >= 23 && Settings.canDrawOverlays(this)) {
            pendingOverlay = false;
            try {
                Intent i = new Intent(this, FloatingShellService.class);
                if (Build.VERSION.SDK_INT >= 26) startForegroundService(i); else startService(i);
            } catch (Exception ignored) {}
            if (web != null) web.evaluateJavascript("try{window.dispatchEvent(new Event('bridge-overlay-granted'))}catch(e){}", null);
        }
        // 插件页宿主能力：选择器办完时主界面不在前台、攒着要切回插件页的，现在切；这一轮不派发新请求（主界面马上要让开），
        // 留着的请求下次回到前台再派。清扫死记录 / 清扫完开新页排在最前（见 runPluginSweep），同样这一轮不派发
        if (runPluginSweep()) return;
        if (plugResumeWanted) { plugResumeWanted = false; if (plugUrl != null) { bringPluginPage(); return; } }
        deliverPluginHost();
    }

    // 画中画进出：通知前端（藏掉/恢复其余界面）。官方判据：退出 PiP 时 Activity 已经 stop = 小窗被关掉
    // （放大回来时 Activity 是 started/resumed），补发 closed:true 让前端暂停视频。
    // 个别版本先回调退出、后 onStop：退出后 1.5s 内紧跟 onStop 也算关掉。
    // PiP 显示中熄屏同样走 onStop，但不会退出 PiP——不再据 isInPictureInPictureMode 误报 closed。
    @Override
    public void onPictureInPictureModeChanged(boolean inPip, android.content.res.Configuration newConfig) {
        super.onPictureInPictureModeChanged(inPip, newConfig);
        if (inPip) { pipExitAt = 0; dispatchPip(true, false); if (vpOpen()) vp.onPip(true, false); return; }
        if (actStopped) { pipExitAt = 0; dispatchPip(false, true); if (vpOpen()) vp.onPip(false, true); return; }
        pipExitAt = SystemClock.uptimeMillis();
        dispatchPip(false, false);
        if (vpOpen()) vp.onPip(false, false);
    }
    @Override
    protected void onStart() {
        super.onStart();
        actStopped = false;
        if (vp != null) vp.onStart();
    }
    @Override
    protected void onStop() {
        super.onStop();
        actStopped = true;
        if (voiceRec != null) voiceRec.cancel(null);
        boolean inPip = Build.VERSION.SDK_INT >= 24 && isInPictureInPictureMode();
        if (!inPip && pipExitAt > 0 && SystemClock.uptimeMillis() - pipExitAt < 1500) { pipExitAt = 0; dispatchPip(false, true); if (vpOpen()) vp.onPip(false, true); }
        if (vp != null) vp.onStop();
    }
    @Override
    protected void onDestroy() {
        if (voiceRec != null) voiceRec.shutdown();
        if (vp != null) vp.release();
        if (nw != null) nw.release();
        super.onDestroy();
    }
    // 自动进小窗开着时，app 自己调起的外部页面（分享、打开方式、设壁纸、文件管理器、选文件…）不算「用户离开」：
    // 带 FLAG_ACTIVITY_NO_USER_ACTION，系统就不回调 onUserLeaveHint，Android 12+ 的 auto-enter 也不触发
    // （startActivity / startActivityForResult 最终都走这里）
    @Override
    public void startActivityForResult(Intent intent, int requestCode, Bundle options) {
        if ((pipAuto || (vpOpen() && vp.wantsAutoPip())) && intent != null) intent.addFlags(Intent.FLAG_ACTIVITY_NO_USER_ACTION);
        super.startActivityForResult(intent, requestCode, options);
    }
    // Android 8–11：播放中按 Home 自动进 PiP（12+ 由 setAutoEnterEnabled 交给系统）。
    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        if ((pipAuto || (vpOpen() && vp.wantsAutoPip())) && !PluginPip.pageBehind() && Build.VERSION.SDK_INT >= 26 && Build.VERSION.SDK_INT < 31) enterPipNow();
    }

    // 系统返回（侧滑手势/返回键）：总是拦下，交给前端逐级关层级（nav.js 的 __bridgeBack：
    // 灯箱/浮层/设置/抽屉/分页→主页）；前端说「已在主页无层可关」才退后台（不杀进程，回来秒续）。
    // 旧方案 onKeyDown 里看 web.canGoBack()——SPA 靠 popstate 补 history 哨兵，连续快速侧滑时
    // 哨兵已被消费、补垫还没跑完，canGoBack() 恰为 false → 直接退出 app。现在不再碰 WebView
    // history，竞态根除；同 harness 壳已验证的模式。
    // 插件页 nav 交接后压在主界面下面：切回只走前端「原生返回」→ resumePluginPage 这一条；到底了是 moveTaskToBack
    // 整个任务退后台，不是 finish 主界面——finish 的话压在下面的插件页会被翻出来。
    @Override
    public void onBackPressed() {
        if (vpOpen() && vp.onBack()) return;
        if (web == null) { super.onBackPressed(); return; }
        web.evaluateJavascript("(window.__bridgeBack&&window.__bridgeBack())?'1':'0'", v -> {
            if (!"\"1\"".equals(v) && !"1".equals(v)) moveTaskToBack(true);
        });
    }

    // 系统权限弹窗结果：只处理「扫一扫」的相机（其余 requestPermissions 调用方各自用到时再查，不在此兑现）。
    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        if (requestCode == SCAN_PERM) {
            String camWanted = pendingScanCam;
            pendingScanCam = null;
            boolean ok = grantResults != null && grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            if (camWanted != null) {
                if (ok) scanCam.start(camWanted);
                else if (web != null) web.evaluateJavascript("try{window.__bridgeScan&&window.__bridgeScan({type:'error',code:'denied'})}catch(e){}", null);
            }
            return;
        }
        if (requestCode == GALLERY_PERM) {
            java.util.ArrayList<String[]> gs;
            synchronized (pendingGallery) { gs = new java.util.ArrayList<>(pendingGallery); pendingGallery.clear(); }
            boolean ok = grantResults != null && grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            for (String[] g : gs) {
                if (ok) saveToGalleryAsync(g[0], g[1]);
                else localDone(g[1], failJson("没有存储权限，存不了相册", "Storage permission denied"));
            }
            return;
        }
        if (requestCode == CAMERA_PERM) {
            PermissionRequest req = pendingCameraRequest;
            pendingCameraRequest = null;
            if (req == null) return;
            boolean ok = grantResults != null && grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            try {
                if (ok) req.grant(new String[]{ PermissionRequest.RESOURCE_VIDEO_CAPTURE });
                else req.deny();   // 前端拿到 NotAllowedError → 提示去系统设置开相机 / 改走相册选图
            } catch (Exception ignored) {}
            return;
        }
        if (requestCode == AUDIO_PERM) {
            PermissionRequest req = pendingAudioRequest;
            pendingAudioRequest = null;
            if (req == null) return;
            boolean ok = grantResults != null && grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            try {
                if (ok) req.grant(new String[]{ PermissionRequest.RESOURCE_AUDIO_CAPTURE });
                else req.deny();   // 前端拿到 NotAllowedError → 提示去系统设置开麦克风
            } catch (Exception ignored) {}
            return;
        }
        if (requestCode == VOICE_PERM) {
            String tok = pendingVoiceToken;
            pendingVoiceToken = null;
            if (tok == null) return;
            boolean ok = grantResults != null && grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            if (ok) voiceRec.start(tok);
            else if (voiceRec != null) voiceRec.emitError(tok, "NotAllowedError", "RECORD_AUDIO denied");
            return;
        }
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
    }

    // accept 非空且每一项都是图片或视频（image/*、video/mp4 这类）才交给照片选择器。
    // 返回照片选择器的类型：只有图片 "image/*"、只有视频 "video/*"、两样都有 ""（不设类型＝都列）；夹了别的类型返回 null。
    private static String pickerMediaType(String[] accept) {
        if (accept == null) return null;
        boolean img = false, vid = false;
        for (String a : accept) {
            if (a == null) continue;
            for (String part : a.split(",")) {
                String t = part.trim().toLowerCase(java.util.Locale.ROOT);
                if (t.isEmpty()) continue;
                if (t.startsWith("image/")) img = true;
                else if (t.startsWith("video/")) vid = true;
                else return null;
            }
        }
        if (img && vid) return "";
        if (img) return "image/*";
        if (vid) return "video/*";
        return null;
    }

    // 系统照片选择器：Android 13+ 自带；11–12 经 Google Play 系统更新（SDK 扩展 R≥2）补上。
    private static boolean photoPickerAvailable() {
        if (Build.VERSION.SDK_INT >= 33) return true;
        if (Build.VERSION.SDK_INT >= 30) {
            try { return android.os.ext.SdkExtensions.getExtensionVersion(Build.VERSION_CODES.R) >= 2; }
            catch (Throwable ignored) {}
        }
        return false;
    }

    // 记住选中文件所在的文件夹。优先让提供方给出祖先链（外部存储、下载都支持）；外部存储再按
    // docId「primary:a/b/c.md」截末段兜底。相册分类、最近文件这类没有文件夹的来源不记，保留上一次的。
    private void rememberPickDir(Uri doc) {
        try {
            if (Build.VERSION.SDK_INT < 26 || doc == null || !DocumentsContract.isDocumentUri(this, doc)) return;
            String auth = doc.getAuthority();
            String parentId = null;
            try {
                DocumentsContract.Path p = DocumentsContract.findDocumentPath(getContentResolver(), doc);
                java.util.List<String> ids = p != null ? p.getPath() : null;
                if (ids != null && ids.size() >= 2) parentId = ids.get(ids.size() - 2);
            } catch (Exception ignored) {}
            if (parentId == null && EXT_STORAGE_AUTH.equals(auth)) {
                String id = DocumentsContract.getDocumentId(doc);
                int colon = id.indexOf(':'), slash = id.lastIndexOf('/');
                if (colon >= 0) parentId = slash > colon ? id.substring(0, slash) : id.substring(0, colon + 1);
            }
            if (parentId == null) return;
            Uri dir = DocumentsContract.buildDocumentUri(auth, parentId);
            getSharedPreferences("bridge", MODE_PRIVATE).edit().putString(PICK_DIR_PREF, dir.toString()).apply();
        } catch (Exception ignored) {}
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILE_CHOOSER) {
            if (fileCallback == null) return;
            Uri[] results = null;
            if (resultCode == Activity.RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    int n = data.getClipData().getItemCount();
                    results = new Uri[n];
                    for (int i = 0; i < n; i++) results[i] = data.getClipData().getItemAt(i).getUri();
                } else if (data.getData() != null) {
                    results = new Uri[]{ data.getData() };
                }
            }
            if (results != null && results.length > 0 && !fileChooserPhotos) rememberPickDir(results[0]);
            fileCallback.onReceiveValue(results); // null = 用户取消（必须回报，否则页面卡住）
            fileCallback = null;
        } else if (requestCode == LOCAL_PICK) {
            if (resultCode == Activity.RESULT_OK && data != null && data.getData() != null) {
                Uri tree = data.getData();
                try {
                    // 持久化读+写权限：重启后仍可访问/写入（无需重新授权）。
                    int perm = Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
                    try { getContentResolver().takePersistableUriPermission(tree, perm); }
                    catch (Exception e) { getContentResolver().takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION); } // 写权限拿不到时至少保住读
                    addSafRoot(getSharedPreferences("bridge", MODE_PRIVATE), tree);   // 追加为一个「本地位置」（去重）
                } catch (Exception ignored) {}
            }
            // 回调前端（成功或取消都回报，让 UI 收尾）。
            if (web != null) web.post(() -> web.evaluateJavascript("try{window.__onLocalRoot&&window.__onLocalRoot()}catch(e){}", null));
        } else if (requestCode == TONE_PICK) {
            if (resultCode == Activity.RESULT_OK && data != null) {
                Uri u = data.getParcelableExtra(android.media.RingtoneManager.EXTRA_RINGTONE_PICKED_URI);
                if (u != null) {
                    String name = "";
                    try { android.media.Ringtone r = android.media.RingtoneManager.getRingtone(this, u); if (r != null) name = r.getTitle(this); } catch (Exception ignored) {}
                    try {
                        org.json.JSONObject o = new org.json.JSONObject().put("uri", u.toString()).put("name", name == null ? "" : name);
                        String js = "try{window.__bridgeTonePicked&&window.__bridgeTonePicked(" + o + ")}catch(e){}";
                        if (web != null) web.post(() -> web.evaluateJavascript(js, null));
                    } catch (Exception ignored) {}
                    MsgNotify.playTone(this, "custom", u.toString());
                }
            }
        } else if (requestCode == UPLOAD_PICK) {
            String opts = pendingUploadOpts;
            pendingUploadOpts = null;
            if (resultCode == Activity.RESULT_OK) UploadService.onPicked(this, data, opts);
        } else {
            super.onActivityResult(requestCode, resultCode, data);
        }
    }
}
