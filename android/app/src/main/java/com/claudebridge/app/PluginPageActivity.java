package com.claudebridge.app;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.lang.ref.WeakReference;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 第三方插件的页面（bridge 插件清单的 ui.panel / ui.settings）。
 *
 * 为什么另起一个页面而不是在主 WebView 里用 iframe：主 WebView 用 addJavascriptInterface 注入的原生桥（AndroidStore 存的登录令牌、
 * BridgeShot、BridgeDownload、BridgeUpload……）会进【所有帧】、不分源，iframe 挡不住。插件是装在服务器上的代码，信任到服务器为止，
 * 不能顺着页面摸到这台手机。所以这里是一个干净的 WebView：不挂任何 JS 接口、不许读本地文件，只开 JS 与 DOM 存储。
 * 页面本身由服务端加了 CSP sandbox（不透明源），调插件接口靠地址里 #t= 的插件票据（见 src/plugins/tickets.mjs）。
 *
 * 入口：前端 lib/pluginPanels.svelte.js → AndroidStore.openPluginPage(url, title, dark)。
 *
 * 宿主能力：这里没有原生桥，页面要主界面办事（跳转、选文件、授权……）就先在服务端开一个
 * 中转请求拿到 req，再导航到 bridge-host://open?req=<req>&kind=<nav|pick>，由 shouldOverrideUrlLoading 拦下转交主界面：
 *   nav  —— 把主界面提到前台去跳转，自己留在后面不销毁：前端落地后记一笔「原生返回」，用户在主界面按返回时
 *           问 hasPluginPage、经 resumePluginPage 把它切回来；记录作废了也不关它，下次打开别的插件页时自然替换掉；
 *   pick —— 把主界面提到前台弹选择器，自己留在后面接着等结果（WebView 不暂停），主界面办完经 resumePluginPage 把它切回来。
 *   两类交接走同一条路（ACTION_PLUGIN_HOST + REORDER_TO_FRONT），主界面那边的派发、去重、onResume 时机完全一样。
 * bridge-host://close 关掉自己（SDK 的 bridge.back()：独立页里 window.close() 关不掉顶层窗口）。
 * 真正的载荷在服务端，这里只传 req、kind 和从页面地址解析出的插件 id，不信地址里的任何其它参数。
 */
public class PluginPageActivity extends Activity {
    public static final String EXTRA_URL = "url";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_DARK = "dark";
    // 主界面 openPluginPage 时发的编号：真关掉时凭它告诉主界面「记下的那一页没了」。不比地址——同一页关掉马上重开，
    // 旧实例的 onDestroy 晚到会把新开那页的记录也清掉
    public static final String EXTRA_SEQ = "seq";
    // 主界面清扫一条「实例已被系统回收、记录还压在任务栈里」的插件页时带的标记（见 sweepDeadRecord）
    static final String EXTRA_CLOSE = "close";

    // 插件页同时只留一个：新开的把旧的收掉。否则「选文件时主界面在前台、用户又点开另一个应用」会叠出好几层，
    // 主界面 REORDER_TO_FRONT 切回时也说不清提的是哪一个。只在 UI 线程写；volatile 是因为主界面的 hasPluginPage
    // 跑在 JavaBridge 线程上要读它（见 resumable）。
    private static volatile WeakReference<PluginPageActivity> live;
    // 任务栈里那条插件页记录的编号（0 = 没有）。和 live 分开记：nav / pick 交接后插件页压在主界面下面，内存紧张（或开了「不保留活动」）
    // 时系统只回收实例、不 finish，live 跟着 onDestroy 清空，记录却还在栈里——光看 live，主界面既关不掉它，新开插件页时也收不掉它，
    // 栈里叠出两条，主界面一旦退出，早关掉的那页又被建出来。所以只在真关掉（finish、或 onDestroy 时 isFinishing）才清。
    // nav 交接之后插件页可能在主界面下面一压就是很久，被回收的机会比 pick（只压一个选择器的工夫）多得多。只在 UI 线程写，volatile 同上。
    private static volatile long recordSeq;
    // 中转请求号：服务端发的 24 字节 base64url；放宽到 16～64 位留余地，其余一概不认
    private static final Pattern HOST_REQ = Pattern.compile("^[A-Za-z0-9_-]{16,64}$");
    // 与 SDK（src/plugins/sdk/bridge-plugin.js）取插件 id 的正则同一条
    private static final Pattern PLUGIN_PATH = Pattern.compile("^/plugins/([a-z][a-z0-9-]{0,47})/");

    private WebView web;
    private String host;
    private String origin;        // 打开时地址的 scheme://authority：中转只认同一台服务器（host 判断不比端口和 scheme，太松）
    private long pageSeq;         // EXTRA_SEQ：真关掉时据此告诉主界面别再按记录重建
    private boolean front;        // 在前台：主界面在前面（选择器开着、或 nav 跳过去了，插件页压在后面）时页面发来的中转一律丢
    private boolean handingOff;   // nav / pick 已交给主界面、onPause 还没到：挡住连点把还没办完的那条顶掉
    private boolean quietFinish;  // 被新开的插件页顶掉：不配关闭转场

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        Intent it = getIntent();
        pageSeq = it.getLongExtra(EXTRA_SEQ, 0);
        // 清扫（主界面 sweepDeadRecord 发起）：
        //   · 记录已经不在了：REORDER_TO_FRONT 找不到同类记录，新建了这个空壳，带着 EXTRA_CLOSE——栈里已经没有插件页，记下的编号作废；
        //   · 记录还在：系统按它当初那份 intent 重建（带 EXTRA_CLOSE 的新 intent 要到 onResume 之前才经 onNewIntent 送到），
        //     凭主界面的记录认出它已经被关掉、或被新开的页顶替了（被收掉之后系统自己把它重建出来，比如主界面退出、它露了出来，也走这里）。
        // 都在搭界面、加载页面之前收掉，一帧也不画；也不向主界面报到，免得旧地址把当前记录盖掉。
        boolean sweep = it.getBooleanExtra(EXTRA_CLOSE, false);
        if (sweep || (state != null && !MainActivity.pluginPageWanted(pageSeq))) {
            if (sweep && (live == null || live.get() == null)) recordSeq = 0;
            finishUnseen();
            return;
        }
        String url = it.getStringExtra(EXTRA_URL);
        String title = it.getStringExtra(EXTRA_TITLE);
        boolean dark = it.getBooleanExtra(EXTRA_DARK, true);
        Uri u = url == null ? null : Uri.parse(url);
        if (u == null || !("https".equals(u.getScheme()) || "http".equals(u.getScheme())) || u.getPath() == null || !u.getPath().startsWith("/plugins/")) {
            quietFinish = true;
            finish();
            return;
        }
        host = u.getHost();
        origin = u.getScheme() + "://" + u.getEncodedAuthority();

        PluginPageActivity old = live == null ? null : live.get();
        if (old != null && old != this && !old.isFinishing()) { old.quietFinish = true; old.finish(); }
        live = new WeakReference<>(this);
        recordSeq = pageSeq;   // 放在收旧页之后：旧页 finish 时按自己的编号清，别把这一条清掉
        // 向主界面报到：进程被杀后由系统恢复回来的插件页，主界面那份静态记录已经没了，不补上的话选择器办完切不回来
        MainActivity.pluginPageOpened(url, title, dark, pageSeq);

        int bg = dark ? Color.rgb(0x1f, 0x1f, 0x1e) : Color.rgb(0xf8, 0xf8, 0xf6);
        int fg = dark ? Color.rgb(0xf8, 0xf8, 0xf6) : Color.rgb(0x12, 0x12, 0x12);
        int line = dark ? Color.argb(0x1f, 0xff, 0xff, 0xff) : Color.argb(0x1a, 0, 0, 0);
        // 窗口底色跟页面走：主题的 windowBackground 是冷启动用的 #0A0A0A，浅色插件页从右边滑进来时，
        // 页面首帧之前那几帧会先露出一整块黑底。
        getWindow().setBackgroundDrawable(new ColorDrawable(bg));
        getWindow().setStatusBarColor(bg);
        getWindow().setNavigationBarColor(bg);
        if (Build.VERSION.SDK_INT >= 23 && !dark) getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(bg);
        root.setFitsSystemWindows(true);

        // 顶栏：返回 + 标题
        FrameLayout bar = new FrameLayout(this);
        bar.setBackgroundColor(bg);
        int barH = dp(48);
        TextView back = new TextView(this);
        back.setText("‹");
        back.setTextColor(fg);
        back.setTextSize(TypedValue.COMPLEX_UNIT_SP, 30);
        back.setGravity(Gravity.CENTER);
        back.setContentDescription(L.t(this, "返回", "Back"));
        back.setOnClickListener(v -> onBackPressed());
        bar.addView(back, new FrameLayout.LayoutParams(dp(52), barH, Gravity.START | Gravity.CENTER_VERTICAL));
        TextView tt = new TextView(this);
        tt.setText(title == null || title.isEmpty() ? L.t(this, "插件", "Plugin") : title);
        tt.setTextColor(fg);
        tt.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        tt.setSingleLine(true);
        tt.setGravity(Gravity.CENTER);
        FrameLayout.LayoutParams tlp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, barH, Gravity.CENTER);
        tlp.leftMargin = dp(56); tlp.rightMargin = dp(56);
        bar.addView(tt, tlp);
        root.addView(bar, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, barH));
        View hair = new View(this);
        hair.setBackgroundColor(line);
        root.addView(hair, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, dp(1) / 2)));

        web = new WebView(this);
        web.setBackgroundColor(bg);
        WebSettings ws = web.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setAllowFileAccess(false);
        ws.setAllowContentAccess(false);
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        ws.setSupportMultipleWindows(false);
        // 不调用 addJavascriptInterface：这个页面没有任何原生桥
        web.setWebChromeClient(new WebChromeClient() {
            // 同 MainActivity：没写 poster 的 <video> 不画系统默认的灰底播放圈
            @Override
            public android.graphics.Bitmap getDefaultVideoPoster() {
                return android.graphics.Bitmap.createBitmap(1, 1, android.graphics.Bitmap.Config.ARGB_8888);
            }
        });
        web.setWebViewClient(new WebViewClient() {
            // 同一台服务器的 /plugins/ 页面留在这里；别的地址（插件页面里的外链）交给系统浏览器
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                Uri t = req.getUrl();
                // bridge-host:// 必须排在下面两条之前：落进 ACTION_VIEW 会被当成外链交给系统、找不到应用后被静默吞掉。
                // 白名单外的一律就地丢弃（返回 true），绝不往下走到 ACTION_VIEW。
                if (t != null && "bridge-host".equalsIgnoreCase(t.getScheme())) { onHostUrl(v, req, t); return true; }
                if (t != null && host != null && host.equals(t.getHost()) && t.getPath() != null && t.getPath().startsWith("/plugins/")) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, t)); } catch (Exception ignored) {}
                return true;
            }
        });
        root.addView(web, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        setContentView(root);
        web.loadUrl(url);
    }

    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    /** bridge-host:// 白名单：只有 open（req + kind）与 close，其余静默丢弃。 */
    private void onHostUrl(WebView v, WebResourceRequest req, Uri t) {
        // 只认主框架：独立模式的 SDK 只跑在顶层页面里（被嵌进 iframe 时它走 postMessage），子框架发来的多半是插件页里嵌的别家内容
        if (!req.isForMainFrame()) return;
        // 压在主界面后面（选择器开着或 nav 跳过去了）、刚交出一条、正在关：一律丢
        if (!front || handingOff || isFinishing()) return;
        String action = t.getHost();
        String path = t.getPath();
        if (path != null && !path.isEmpty() && !"/".equals(path)) return;
        if ("close".equals(action)) { finish(); return; }
        if (!"open".equals(action)) return;
        String rq = t.getQueryParameter("req");
        String kind = t.getQueryParameter("kind");
        if (rq == null || !HOST_REQ.matcher(rq).matches()) return;
        if (!"nav".equals(kind) && !"pick".equals(kind)) return;
        // 插件 id 只从当前页面地址解析，不信 query：否则插件 A 的页面能冒充插件 B 去要选择器
        String plugin = pluginOf(v.getUrl());
        if (plugin == null) return;
        String json;
        try { json = new org.json.JSONObject().put("req", rq).put("kind", kind).put("plugin", plugin).toString(); }
        catch (Exception e) { return; }
        // nav（跳转）与 pick（选择器）同一条路：主界面以 REORDER_TO_FRONT 提到前台，插件页留在后面不销毁；插件页向右让开、主界面从视差位回来。
        //   pick —— 页面在 _bridge/host/wait 上接着等结果，主界面办完经 resumePluginPage 切回来；
        //   nav  —— 留在后面不销毁：交接完就 finish 的话，用户在跳去的地方按返回只能回到主页、回不到这个应用。
        //           前端落地后记一笔「原生返回」，主界面按返回时 hasPluginPage 为真就 resumePluginPage 切回来。
        // 必须带 REORDER_TO_FRONT：插件页压着时 Main 不在栈顶，singleTop 不生效，不带就会多建一个主界面（第二个 WebView 重载整个前端）。
        // 栈里没有主界面（插件页只由主界面打开，理论上不会）时它会新建一个，请求照样在 onCreate 里收下，所以不用再兜底拉起。
        handingOff = true;
        try {
            startActivity(new Intent(this, MainActivity.class)
                    .setAction(MainActivity.ACTION_PLUGIN_HOST)
                    .putExtra(MainActivity.EXTRA_PLUGIN_HOST, json)
                    .addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT));
            overridePendingTransition(R.anim.plugin_under_in, R.anim.plugin_exit);
        } catch (Exception e) { handingOff = false; }
    }

    /** 当前页面地址 → 插件 id；不是打开时那台服务器、不在 /plugins/<id>/ 下就 null。 */
    private String pluginOf(String cur) {
        if (cur == null || origin == null) return null;
        Uri c = Uri.parse(cur);
        if (!origin.equalsIgnoreCase(c.getScheme() + "://" + c.getEncodedAuthority())) return null;
        String p = c.getEncodedPath();
        if (p == null) return null;
        Matcher m = PLUGIN_PATH.matcher(p);
        return m.find() ? m.group(1) : null;
    }

    /** 主界面要关插件页（AndroidStore.closePluginPage）：不管它在前台还是压在后面。关掉了一个活着的实例才返回 true；
        返回 false 时记录可能还在栈里（实例被回收），主界面再看 hasDeadRecord 决定要不要清扫。UI 线程调。 */
    static boolean closeLive() {
        PluginPageActivity p = live == null ? null : live.get();
        if (p == null || p.isFinishing()) return false;
        p.finish();
        return true;
    }

    /** 任务栈里有一条插件页记录、实例却已经被系统回收了（只有重建出来才关得掉）。UI 线程调（resumable 例外，见那里）。 */
    static boolean hasDeadRecord() {
        WeakReference<PluginPageActivity> l = live;
        return recordSeq != 0 && (l == null || l.get() == null);
    }

    /** 栈里有一条插件页能切回（主界面 hasPluginPage 用；主界面那边还要再看它自己的记录 plugUrl）：
          · 活着的实例，没在关（压在主界面后面，或者此刻就在前台）；
          · 或者 hasDeadRecord 认为还在的那条——实例被系统回收了、记录还压在栈里，REORDER_TO_FRONT 会让系统按记录重建它
            （重建时 onCreate 凭 pluginPageWanted 放行，页面重新加载）。
        进程被杀、系统只恢复了主界面的情况：这里的静态记录全没了，栈底那条旧记录认不出来，回 false（主界面那份 plugUrl 也没了，
        本来也切不回去；那条旧记录无害，主界面从不 finish，按返回到底是 moveTaskToBack，它翻不出来）。
        跑在 JavaBridge 线程上：live / recordSeq 是 volatile，读到的是一个说得过去的快照；真要切时 resumePluginPage 在 UI 线程上再判一次。 */
    static boolean resumable() {
        WeakReference<PluginPageActivity> l = live;
        PluginPageActivity p = l == null ? null : l.get();
        if (p != null) return !p.isFinishing();
        return recordSeq != 0;
    }

    /** 实例和记录都没了（正在关的实例在 onDestroy 之前都不算没了）：PluginPip 据此判断主界面进小窗时任务里是否只剩它自己。UI 线程调。 */
    static boolean gone() {
        WeakReference<PluginPageActivity> l = live;
        return (l == null || l.get() == null) && recordSeq == 0;
    }

    /** 清扫那条死记录：REORDER_TO_FRONT 把它提到前台，系统重建时它在 onCreate 里认出自己没人要了，不画就收掉
        （记录其实已经不在了的话，新建出来的空壳看到 EXTRA_CLOSE 也一样收掉）。前后都不配转场，看上去主界面一直没动。
        发出了 startActivity 才返回 true，主界面要等自己 onResume（清扫完）再做下一步。from 必须是前台的主界面，UI 线程调。 */
    static boolean sweepDeadRecord(Activity from) {
        if (!hasDeadRecord()) return false;
        try {
            from.startActivity(new Intent(from, PluginPageActivity.class)
                    .putExtra(EXTRA_CLOSE, true)
                    .addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT));
            from.overridePendingTransition(0, 0);
            return true;
        } catch (Exception e) {
            recordSeq = 0;   // 扫不了就当没有，别让主界面一直卡在「先清扫」上
            return false;
        }
    }

    /** 清扫用的收尾：此刻它就在栈顶（被提上来或刚建出来），关掉时不配转场，主界面原样露回来。 */
    private void finishUnseen() {
        quietFinish = true;
        finish();
        overridePendingTransition(0, 0);
    }

    /** 插件页此刻就在前台（主界面 resumePluginPage 据此什么都不做）。UI 线程调。 */
    static boolean liveInFront() {
        PluginPageActivity p = live == null ? null : live.get();
        return p != null && p.front && !p.isFinishing();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        // 清扫的 intent 送到了一个还活着的实例（onCreate 那道判断没拦住，理论上不会）：照样收掉，别把它当成切回
        if (intent != null && intent.getBooleanExtra(EXTRA_CLOSE, false)) { finishUnseen(); return; }
        // 选择器办完、或 nav 跳过去后用户按返回，主界面 resumePluginPage 把它切回来：只换 intent，不重新加载——
        // pick 时页面正在 _bridge/host/wait 上等结果，重载就前功尽弃；nav 时用户要回到的就是离开时的样子
        setIntent(intent);
    }

    // 注意：这里和 MainActivity 都别调 WebView.pauseTimers()——它是进程级的，会把压在后面等选择结果的插件页和主界面一起冻住
    @Override
    protected void onResume() {
        super.onResume();
        front = true;
        handingOff = false;
        MainActivity.pluginPageShown();
    }

    @Override
    protected void onPause() {
        super.onPause();
        front = false;
    }

    // 压到主界面后面（nav / pick 交接）时让页面知道自己看不见了：WebView.onPause 只停动画、定位这类，不停 JS 和网络
    // （pick 在 _bridge/host/wait 上的长轮询照常等），但会把 document.visibilityState 明确置成 hidden——SDK 据此停掉「正看着这个会话」的报到：
    // nav 之后插件页在后面一压就是很久，别让它一直冒充在看、把会话结束的通知吞掉。放在 onStop / onStart 而不是
    // onPause / onResume：分屏、弹框时页面还看得见。这是单个 WebView 的，和进程级的 pauseTimers 不是一回事。
    @Override
    protected void onStart() {
        super.onStart();
        if (web != null) web.onResume();
    }

    @Override
    protected void onStop() {
        super.onStop();
        if (web != null) web.onPause();
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) { web.goBack(); return; }
        super.onBackPressed();
    }

    /** 关闭转场一处配齐：返回钮、系统返回（super.onBackPressed 走 finish）、bridge-host 的 close 都经过这里。
        系统只给前台页面套 overridePendingTransition，被顶掉的旧页面（quietFinish）本来也没有转场，这里明确不配；
        压在主界面后面被关掉的（nav / pick 交接后主界面 closePluginPage、或新开插件页把它顶掉）也不配——老版本系统会把它
        挂到主界面接下来那次转场上，主界面莫名其妙地往右滑一下。 */
    @Override
    public void finish() {
        // 当场告诉主界面这页没了（onDestroy 要等主界面 onResume 之后才到，见 MainActivity.pluginPageClosed）
        MainActivity.pluginPageClosed(pageSeq);
        if (pageSeq != 0 && recordSeq == pageSeq) recordSeq = 0;
        super.finish();
        if (!quietFinish && front) overridePendingTransition(R.anim.plugin_under_in, R.anim.plugin_exit);
    }

    @Override
    protected void onDestroy() {
        if (live != null && live.get() == this) live = null;
        // 真关掉、不是被系统回收：自己 finish 的在 finish() 里已经报过，这里补上系统替它收尾的（点通知 CLEAR_TOP 清栈等）
        // ——主界面别再按记下的地址把它重建出来。只是被回收（不是 isFinishing）的，记录还在栈里，recordSeq 留着
        if (isFinishing()) {
            MainActivity.pluginPageClosed(pageSeq);
            if (pageSeq != 0 && recordSeq == pageSeq) recordSeq = 0;
        }
        if (web != null) {
            try { web.stopLoading(); web.destroy(); } catch (Exception ignored) {}
            web = null;
        }
        super.onDestroy();
    }
}
