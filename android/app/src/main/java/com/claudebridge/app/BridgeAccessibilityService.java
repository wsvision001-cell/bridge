package com.claudebridge.app;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.AccessibilityServiceInfo;
import android.accessibilityservice.GestureDescription;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.Rect;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * 手机操控 Tier 3「眼睛与手」（v2，09-25 翻修）。
 *
 * PhoneControlService 收到无障碍类命令 → 调本服务的 instance：
 *   · observe()        一次完整观察：所有窗口（上层弹窗在前）+ 元素清单（可点容器合并子文字当标签）+ 截图
 *                      （能读到元素时画同编号的框 = Set-of-Mark；读不到时画 0–100 坐标网格）
 *   · awaitIdle()      等界面静下来（别家 app 的无障碍事件静默 N ms），动作后再观察，省掉 wait→screen 来回
 *   · locate → tapAt、swipePx、planScroll、dragPx、pinchPx  dispatchGesture；按编号点之前先 refresh 核对元素
 *                      还在、内容没被列表复用成别的东西，不对就报错而不是点空
 *   · setText / readText / imeEnter  无障碍写字、回读核对、对输入框按回车（API 30+）
 *   · global(back/home/recents/notifications)  performGlobalAction
 *
 * 范式：观察 → 按编号动手 → 观察。编号在最近三次观察之内都认（见 gens）。
 * 用户必须在系统设置里手动打开本服务（无障碍是系统级闸）。instance 在连接时置、断开时清。
 */
public class BridgeAccessibilityService extends AccessibilityService {
    public static volatile BridgeAccessibilityService instance;
    private final Handler main = new Handler(Looper.getMainLooper());

    // —— 界面静默检测：最近一次【别家 app】的无障碍事件时间（自己外壳的动画不算）——
    private volatile long lastUiEventAt = 0;

    // 编号表：最近三次观察各留一份。编号在 0–9999 里循环取，三次之内互不相同——模型拿上一屏的编号来点时，
    // 要么找到当时那个元素、要么报过期，不会落到这一屏同序号的另一个元素上（每个动作都会自动再观察一次，
    // 上一屏的编号被拿来用是常事）。
    private static final int REF_MOD = 10000, GEN_KEEP = 3;
    static final class Gen { int no; long at; final List<NodeRec> recs = new ArrayList<>(); }
    private final List<Gen> gens = new ArrayList<>();
    private int refNext = 0, genNo = 0;
    // 按需附截图（observe=auto）要记的：上一张发出去的截图是哪个 app 的、之后又观察了几次
    private String lastShotPkg = "";
    private int obsSinceShot = 0;
    // 用户自己碰屏幕的时刻（外壳触层的 ACTION_OUTSIDE 报来，扣掉我们自己发手势的那一段）
    private volatile long userTouchAt = 0, ownFrom = 0, ownUntil = 0;
    private volatile String lastSig = null;
    // 画面指纹（截图的 dHash）：元素清单只覆盖无障碍元素，网页/画布/视频变了签名不变——带截图时用它补判「画面变没变」。
    private volatile String shotPix = null;                  // 最近一张截图的指纹（shotOnce 写，observe 取）
    private volatile String lastPix = null, lastPixSig = null; // 最近一次带截图的观察：指纹 + 当时的元素签名
    private volatile long lastPixAt = 0;
    static class NodeRec {
        Rect bounds; AccessibilityNodeInfo node; String label = ""; String own = "";
        boolean editable, clickable, scrollable, textOnly; int win; int ref;
    }

    @Override public void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
        // 运行时补订「窗口增减」「滚动」事件（改 xml 配置要用户关开一次无障碍才生效，运行时设不用）。
        try {
            AccessibilityServiceInfo info = getServiceInfo();
            if (info != null) {
                info.eventTypes |= AccessibilityEvent.TYPE_WINDOWS_CHANGED | AccessibilityEvent.TYPE_VIEW_SCROLLED;
                setServiceInfo(info);
            }
        } catch (Exception ignored) {}
        applyKeyFilter();
        FloatingShellService.onA11yChanged();
    }

    // ———————————————————————— 音量下键叫停 ————————————————————————
    /** 系统有没有把按键交给本服务（xml 里声明了能力、且用户在那之后开过一次无障碍才有）。 */
    public boolean keyFilterReady() {
        try {
            AccessibilityServiceInfo info = getServiceInfo();
            return info != null && (info.getCapabilities() & AccessibilityServiceInfo.CAPABILITY_CAN_REQUEST_FILTER_KEY_EVENTS) != 0;
        } catch (Exception e) { return false; }
    }
    /** 按设置开关请求 / 放弃按键过滤：关着时一个按键都不经过我们。 */
    public void applyKeyFilter() {
        try {
            AccessibilityServiceInfo info = getServiceInfo();
            if (info == null) return;
            boolean want = PcPolicy.estopKey(this);
            boolean has = (info.flags & AccessibilityServiceInfo.FLAG_REQUEST_FILTER_KEY_EVENTS) != 0;
            if (want == has) return;
            if (want) info.flags |= AccessibilityServiceInfo.FLAG_REQUEST_FILTER_KEY_EVENTS;
            else info.flags &= ~AccessibilityServiceInfo.FLAG_REQUEST_FILTER_KEY_EVENTS;
            setServiceInfo(info);
        } catch (Exception ignored) {}
    }
    private static final long ESTOP_HOLD_MS = 600;
    private boolean volDown = false, volFired = false;
    private final Runnable volHold = () -> {
        if (!volDown || volFired) return;
        volFired = true;
        PhoneControlService.hardStop(this);
    };
    /**
     * 只在有会话正在操作这台手机时接管音量下键：按住 0.6 秒 = 叫停；短按照常调音量（由我们代调一格，
     * 因为按下那一刻还不知道是不是长按，只能先吃掉）。别的键、没在操作时一律原样放行。
     */
    @Override protected boolean onKeyEvent(KeyEvent e) {
        if (e == null || e.getKeyCode() != KeyEvent.KEYCODE_VOLUME_DOWN) return false;
        if (e.getAction() == KeyEvent.ACTION_DOWN) {
            if (volDown) return true;                                   // 长按的自动重复
            if (!PcPolicy.estopKey(this) || !PhoneControlService.operating()) return false;
            volDown = true; volFired = false;
            main.postDelayed(volHold, ESTOP_HOLD_MS);
            return true;
        }
        if (e.getAction() == KeyEvent.ACTION_UP && volDown) {
            volDown = false;
            main.removeCallbacks(volHold);
            if (!volFired) {
                try {
                    android.media.AudioManager am = (android.media.AudioManager) getSystemService(AUDIO_SERVICE);
                    if (am != null) am.adjustSuggestedStreamVolume(android.media.AudioManager.ADJUST_LOWER,
                            android.media.AudioManager.USE_DEFAULT_STREAM_TYPE, android.media.AudioManager.FLAG_SHOW_UI);
                } catch (Exception ignored) {}
            }
            return true;
        }
        return false;
    }
    @Override public void onAccessibilityEvent(AccessibilityEvent e) {
        if (e == null) return;
        CharSequence p = e.getPackageName();
        if (p != null && getPackageName().contentEquals(p)) return;   // 外壳/输入法自己的动画不算「界面在动」
        lastUiEventAt = SystemClock.uptimeMillis();
        int ty = e.getEventType();
        if ((ty == AccessibilityEvent.TYPE_WINDOWS_CHANGED || ty == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) && FloatingShellService.RUNNING) {
            // 键盘升降、换了输入框：外壳要知道键盘上沿和正在输入的框在哪（卡不压它们）。窗口事件成串地来，合并成一次
            main.removeCallbacks(imeProbe);
            main.postDelayed(imeProbe, 90);
        }
    }
    private final Runnable imeProbe = () -> {
        try {
            Rect ime = null;
            List<AccessibilityWindowInfo> ws = getWindows();
            if (ws != null) for (AccessibilityWindowInfo w : ws) {
                if (w == null || w.getType() != AccessibilityWindowInfo.TYPE_INPUT_METHOD) continue;
                Rect b = new Rect(); w.getBoundsInScreen(b);
                if (b.height() > 0) { ime = b; break; }
            }
            Rect focus = null;
            if (ime != null) {
                AccessibilityNodeInfo f = focusedInput();
                if (f != null) { focus = new Rect(); f.getBoundsInScreen(focus); if (focus.height() <= 0) focus = null; }
            }
            FloatingShellService.onIme(ime, focus);
        } catch (Exception ignored) {}
    };
    @Override public void onInterrupt() { }
    @Override public boolean onUnbind(Intent i) { instance = null; FloatingShellService.onA11yChanged(); return super.onUnbind(i); }
    @Override public void onDestroy() { instance = null; super.onDestroy(); }

    /** 等界面静下来：quietMs 内没有别家 app 的无障碍事件即算稳定，最多等 maxMs。返回 {耗时ms, 是否静下来(1/0)}。 */
    public long[] awaitIdle(long quietMs, long maxMs) {
        long start = SystemClock.uptimeMillis();
        try { Thread.sleep(Math.min(120, Math.max(0, maxMs))); } catch (InterruptedException ignored) {}
        while (true) {
            long now = SystemClock.uptimeMillis();
            if (now - lastUiEventAt >= quietMs) return new long[] { now - start, 1 };
            if (now - start >= maxMs) return new long[] { now - start, 0 };
            try { Thread.sleep(50); } catch (InterruptedException e) { return new long[] { now - start, 0 }; }
        }
    }
    /**
     * 打开类动作用：只认动作发出（sinceMs，uptimeMillis）之后来过的事件——发完 intent 系统还没来得及发事件时，
     * 上一个事件早就过去很久，按「距上次事件多久」会立刻误判静止、截到动作前的界面。
     * 动作后一直没有事件：至少等 NO_EVENT_MIN_MS 才判定（返回值同上）。
     */
    private static final long NO_EVENT_MIN_MS = 600;
    public long[] awaitIdle(long quietMs, long maxMs, long sinceMs) {
        long start = SystemClock.uptimeMillis();
        try { Thread.sleep(Math.min(120, Math.max(0, maxMs))); } catch (InterruptedException ignored) {}
        while (true) {
            long now = SystemClock.uptimeMillis();
            long last = lastUiEventAt;
            boolean idle = last > sinceMs ? now - last >= quietMs : now - sinceMs >= NO_EVENT_MIN_MS && now - last >= quietMs;
            if (idle) return new long[] { now - start, 1 };
            if (now - start >= maxMs) return new long[] { now - start, 0 };
            try { Thread.sleep(50); } catch (InterruptedException e) { return new long[] { now - start, 0 }; }
        }
    }

    // ———————————————————————— 观察 ————————————————————————
    /** 一次快照（不发编号）：窗口、元素、前台包名、键盘、签名。 */
    static class Snap {
        JSONArray windows = new JSONArray();
        List<Elem> elems = new ArrayList<>();
        String pkg = "";
        boolean imeVisible = false; Rect imeBounds = null;
        int total = 0; boolean truncated = false; String sig = "";
        String note = null;
        boolean canvas = false;   // 画面里有占屏 30% 以上的网页 / 画布 / 视频类控件（清单说不全它里面的东西）
    }
    static class Elem {
        AccessibilityNodeInfo node; Rect b; String own = ""; StringBuilder absorbed = new StringBuilder();
        boolean inter, clickable, longClickable, editable, checkable, checked, scrollable, selected, focused, password, textOnly;
        String cls = "", id = "", hint = ""; int win;
        PcNodes.Extra x;
        String label() {
            String abs = absorbed.toString().trim();
            String l = own;
            if (l.isEmpty()) l = abs;
            else if (!abs.isEmpty() && !l.contains(abs) && !abs.contains(l)) l = l + " · " + abs;
            return clip(l, 80);
        }
        void absorb(String t) {
            if (absorbed.length() >= 80 || t.isEmpty()) return;
            if (absorbed.indexOf(t) >= 0 || own.contains(t)) return;
            if (absorbed.length() > 0) absorbed.append(' ');
            absorbed.append(t);
        }
    }

    private static final int MAX_ELEMS = 180;

    private Snap collect() {
        Snap s = new Snap();
        List<AccessibilityWindowInfo> ws = null;
        try { ws = getWindows(); } catch (Exception ignored) {}
        List<AccessibilityWindowInfo> wins = new ArrayList<>();
        if (ws != null) wins.addAll(ws);
        // 上层在前（layer 大的在上）
        wins.sort((a, b) -> Integer.compare(b.getLayer(), a.getLayer()));
        int[] wh = realWH();
        String self = getPackageName();
        String activePkg = null, topAppPkg = null;
        int wi = 0;
        for (AccessibilityWindowInfo w : wins) {
            if (w == null) continue;
            int type = w.getType();
            Rect wb = new Rect(); w.getBoundsInScreen(wb);
            if (type == AccessibilityWindowInfo.TYPE_INPUT_METHOD) { s.imeVisible = true; s.imeBounds = wb; continue; }
            if (type == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY || type == 5 /* 分屏分隔条 */ || type == 6 /* 放大镜 */) continue;
            AccessibilityNodeInfo root = null;
            try { root = w.getRoot(); } catch (Exception ignored) {}
            if (root == null) continue;
            String pkg = root.getPackageName() == null ? "" : root.getPackageName().toString();
            // 自己的悬浮外壳（非应用窗口）不算；用户就在 bridge 里时（应用窗口）照常读。
            if (self.equals(pkg) && type != AccessibilityWindowInfo.TYPE_APPLICATION) continue;
            // 状态栏/导航栏常驻，只在它是活动窗口（下拉了通知栏/快捷设置）时才读。
            if ("com.android.systemui".equals(pkg) && !w.isActive() && !w.isFocused()) continue;
            if (wb.width() <= 0 || wb.height() <= 0) continue;
            JSONObject wj = new JSONObject();
            try {
                wj.put("i", wi); wj.put("type", type); wj.put("pkg", pkg);
                CharSequence title = Build.VERSION.SDK_INT >= 24 ? w.getTitle() : null;
                if (title != null && title.length() > 0) wj.put("title", clip(title.toString(), 40));
                wj.put("bounds", new JSONArray().put(wb.left).put(wb.top).put(wb.right).put(wb.bottom));
                if (w.isActive()) wj.put("active", true);
                if (w.isFocused()) wj.put("focused", true);
            } catch (Exception ignored) {}
            s.windows.put(wj);
            if (type == AccessibilityWindowInfo.TYPE_APPLICATION) {
                if (topAppPkg == null) topAppPkg = pkg;
                if (activePkg == null && (w.isActive() || w.isFocused())) activePkg = pkg;
            }
            long winArea = (long) Math.max(1, wb.width()) * Math.max(1, wb.height());
            List<Elem> mine = new ArrayList<>();
            int[] total = { 0 };
            walk(root, 0, wi, null, winArea, false, mine, total, s);
            if (mine.isEmpty() && total[0] > 1) walk(root, 0, wi, null, winArea, true, mine, total, s);   // 有的 ROM 把 isVisibleToUser 误报 false → 按 bounds 宽松兜底
            s.total += total[0];
            // 本窗口内：从上到下、从左到右
            mine.sort((a, b) -> Math.abs(a.b.top - b.b.top) > 12 ? Integer.compare(a.b.top, b.b.top) : Integer.compare(a.b.left, b.b.left));
            for (Elem e : mine) {
                // 去噪：没标签又大到占半个窗口的「可点容器」点中心没意义（滚动区保留，滚动要用）
                if (!e.scrollable && !e.editable && e.label().isEmpty() && e.id.isEmpty()
                        && (long) e.b.width() * e.b.height() > winArea * 0.5) continue;
                if (s.elems.size() >= MAX_ELEMS) { s.truncated = true; break; }
                s.elems.add(e);
            }
            wi++;
        }
        // 兜底：getWindows 拿不到（极少数 ROM）→ 退回活动窗口根
        if (s.windows.length() == 0) {
            AccessibilityNodeInfo root = getRootInActiveWindow();
            if (root != null) {
                String pkg = root.getPackageName() == null ? "" : root.getPackageName().toString();
                activePkg = pkg;
                int[] total = { 0 };
                List<Elem> mine = new ArrayList<>();
                walk(root, 0, 0, null, (long) wh[0] * wh[1], false, mine, total, s);
                s.total += total[0];
                mine.sort((a, b) -> Math.abs(a.b.top - b.b.top) > 12 ? Integer.compare(a.b.top, b.b.top) : Integer.compare(a.b.left, b.b.left));
                for (Elem e : mine) { if (s.elems.size() >= MAX_ELEMS) { s.truncated = true; break; } s.elems.add(e); }
            }
        }
        s.pkg = activePkg != null ? activePkg : (topAppPkg != null ? topAppPkg : "");
        // 签名：包名 + 每个元素的标签与位置 → 判「动作后画面变没变」
        StringBuilder sb = new StringBuilder(s.pkg);
        for (Elem e : s.elems) {
            sb.append('|').append(e.label()).append('@').append(e.b.left).append(',').append(e.b.top).append(',').append(e.b.right).append(',').append(e.b.bottom);
            // 开关拨了、按钮从置灰变可点、滑块挪了：位置和文字都没变，但画面确实变了
            if (e.checked) sb.append('c');
            if (e.selected) sb.append('s');
            if (e.x != null) {
                if (!e.x.enabled) sb.append('d');
                if (!e.x.state.isEmpty()) sb.append('~').append(e.x.state);
                if (e.x.hasRange) sb.append('=').append(Math.round(e.x.rCur * 100));
            }
        }
        sb.append("|ime=").append(s.imeVisible);
        s.sig = Integer.toHexString(sb.toString().hashCode()) + ":" + s.elems.size();
        if (s.elems.isEmpty()) {
            if (self.equals(s.pkg)) s.note = "现在前台是 bridge 自己——用户停在了 bridge 界面，目标 app 不在前台。请用户切到目标 app，或先 phone_open_app。";
            else if (s.windows.length() == 0) s.note = "读不到任何窗口（页面还在加载，或是系统受保护界面）。";
        }
        return s;
    }

    /** 递归收集。owner = 最近的「可点容器」，其下纯文字并进它的标签（不单列）。 */
    private void walk(AccessibilityNodeInfo node, int depth, int win, Elem owner, long winArea, boolean lenient, List<Elem> out, int[] total, Snap snap) {
        if (node == null || depth > 60 || out.size() > 700) return;
        Elem nextOwner = owner;
        try {
            total[0]++;
            Rect r = new Rect(); node.getBoundsInScreen(r);
            boolean visible = lenient ? (r.width() > 0 && r.height() > 0) : node.isVisibleToUser();
            if (visible && r.width() > 0 && r.height() > 0) {
                if (!snap.canvas && (long) r.width() * r.height() > winArea * 0.3) {
                    CharSequence cn = node.getClassName();
                    String c = cn == null ? "" : cn.toString();
                    if (c.contains("WebView") || c.contains("SurfaceView") || c.contains("TextureView")) snap.canvas = true;
                }
                boolean password = node.isPassword();
                String hint = "";
                if (Build.VERSION.SDK_INT >= 26) hint = str(node.getHintText());
                String own = ownText(node);
                boolean clickable = node.isClickable(), lc = node.isLongClickable(), ed = node.isEditable(),
                        ck = node.isCheckable(), sc = node.isScrollable();
                boolean inter = clickable || lc || ed || ck || sc;
                if (inter) {
                    Elem e = new Elem();
                    e.node = node; e.b = r; e.own = clip(own, 80); e.win = win; e.inter = true;
                    e.clickable = clickable; e.longClickable = lc; e.editable = ed; e.checkable = ck; e.checked = node.isChecked();
                    e.scrollable = sc; e.selected = node.isSelected(); e.focused = node.isFocused(); e.password = password;
                    e.cls = shortCls(node.getClassName()); e.hint = clip(hint, 40);
                    e.x = PcNodes.read(node);
                    String rid = node.getViewIdResourceName();
                    if (rid != null) { int k = rid.indexOf(":id/"); e.id = k >= 0 ? rid.substring(k + 4) : rid; }
                    out.add(e);
                    // 可点/可勾且不太大的容器才「吃」子文字；滚动区、输入框、铺满半屏的大容器不吃
                    boolean canOwn = (clickable || lc || ck) && !ed && (long) r.width() * r.height() < winArea * 0.4;
                    if (canOwn) nextOwner = e;
                    else if (sc) nextOwner = null;
                } else if (!own.isEmpty()) {
                    if (owner != null) owner.absorb(clip(own, 60));
                    else {
                        Elem e = new Elem();
                        e.node = node; e.b = r; e.own = clip(own, 80); e.win = win; e.textOnly = true;
                        e.cls = shortCls(node.getClassName()); e.selected = node.isSelected(); e.checked = node.isChecked();
                        out.add(e);
                    }
                }
            }
            for (int i = 0; i < node.getChildCount(); i++) walk(node.getChild(i), depth + 1, win, nextOwner, winArea, lenient, out, total, snap);
        } catch (Exception ignored) {}
    }

    /** 截图要不要带：不带 / 带 / 看情况（清单说得清就不带）。 */
    static final int SHOT_NO = 0, SHOT_YES = 1, SHOT_AUTO = 2;
    /**
     * 完整观察（发一批新编号）。wantEls 决定带不带清单；shot 见上；som=能读到元素时在截图上画编号框；
     * grid=读不到元素时画网格；clean=给用户看的干净截图（什么都不画）。
     * sigBefore：动作前的画面签名，只给「看情况」那一档用——清单前后没变时这一下多半没生效，要附图让模型自己判断。
     */
    public synchronized JSONObject observe(boolean wantEls, int shot, boolean som, boolean grid, boolean clean, String sigBefore) throws Exception {
        Snap s = collect();
        Gen g = new Gen();
        g.no = ++genNo; g.at = SystemClock.uptimeMillis();
        long prevAt = 0;
        synchronized (gens) { if (!gens.isEmpty()) prevAt = gens.get(gens.size() - 1).at; }
        JSONArray els = new JSONArray();
        List<int[]> boxes = new ArrayList<>();
        int unlabeled = 0;
        for (Elem e : s.elems) {
            NodeRec rec = new NodeRec();
            rec.bounds = e.b; rec.node = e.node; rec.label = e.label(); rec.own = e.own;
            rec.editable = e.editable; rec.clickable = e.clickable || e.longClickable || e.checkable; rec.scrollable = e.scrollable;
            rec.textOnly = e.textOnly; rec.win = e.win;
            rec.ref = refNext; refNext = (refNext + 1) % REF_MOD;
            g.recs.add(rec);
            JSONObject o = new JSONObject();
            o.put("i", rec.ref);
            if (s.windows.length() > 1) o.put("w", e.win);
            String label = rec.label;
            if (!label.isEmpty()) o.put("label", label);
            if (!e.hint.isEmpty()) o.put("hint", e.hint);
            if (label.isEmpty()) { o.put("cls", e.cls); if (!e.id.isEmpty()) o.put("id", e.id); }
            o.put("bounds", new JSONArray().put(e.b.left).put(e.b.top).put(e.b.right).put(e.b.bottom));
            if (e.clickable) o.put("clickable", true);
            if (e.longClickable) o.put("longClickable", true);
            if (e.editable) o.put("editable", true);
            if (e.checkable) o.put("checkable", true);
            if (e.checked) o.put("checked", true);
            if (e.scrollable) o.put("scrollable", true);
            if (e.selected) o.put("selected", true);
            if (e.focused && e.editable) o.put("focused", true);
            if (e.password) o.put("password", true);
            PcNodes.Extra x = e.x;
            if (x != null) {
                if (!x.enabled) o.put("enabled", false);
                if (!x.state.isEmpty()) o.put("state", x.state);
                if (x.hasRange) { JSONObject r = new JSONObject(); r.put("min", x.rMin); r.put("max", x.rMax); r.put("cur", x.rCur); o.put("range", r); }
                if (x.row >= 0) o.put("row", x.row);
                if (x.col >= 0) o.put("col", x.col);
                if (x.actions != null && !x.actions.isEmpty()) o.put("actions", new JSONArray(x.actions));
            }
            els.put(o);
            if (!e.textOnly) boxes.add(new int[] { rec.ref, e.b.left, e.b.top, e.b.right, e.b.bottom, e.scrollable && !e.clickable ? 1 : 0 });
            if (e.clickable && !e.editable && label.isEmpty() && e.hint.isEmpty()) unlabeled++;
        }
        synchronized (gens) { gens.add(g); while (gens.size() > GEN_KEEP) gens.remove(0); }
        lastSig = s.sig;
        JSONObject out = new JSONObject();
        int[] wh = realWH();
        out.put("package", s.pkg);
        out.put("screenW", wh[0]); out.put("screenH", wh[1]);
        out.put("windows", s.windows);
        out.put("gen", g.no);
        if (s.imeVisible) {
            JSONObject ime = new JSONObject(); ime.put("visible", true);
            if (s.imeBounds != null) ime.put("bounds", new JSONArray().put(s.imeBounds.left).put(s.imeBounds.top).put(s.imeBounds.right).put(s.imeBounds.bottom));
            out.put("ime", ime);
        }
        if (wantEls) out.put("elements", els);
        if (s.truncated) out.put("truncated", true);
        if (s.note != null) out.put("note", s.note);
        out.put("sig", s.sig);
        long ut = userTouchAt;
        if (ut > 0 && prevAt > 0 && ut > prevAt) { JSONObject u = new JSONObject(); u.put("agoMs", SystemClock.uptimeMillis() - ut); out.put("userTouch", u); }

        boolean wantShot = shot == SHOT_YES;
        if (shot == SHOT_AUTO) {
            // 清单说得清的界面不附图（省一次截图和一张图的流量）；下面任一条成立就说明清单不够，附上
            String why = null;
            if (s.elems.size() < 6) why = "few";
            else if (s.truncated) why = "truncated";
            else if (unlabeled >= 3) why = "unlabeled";
            else if (s.canvas) why = "canvas";
            else if (!s.pkg.equals(lastShotPkg)) why = "new_app";
            else if (sigBefore != null && sigBefore.equals(s.sig)) why = "unchanged";
            else if (obsSinceShot >= 8) why = "stale";
            wantShot = why != null;
            out.put("shot", why == null ? "skipped" : why);
        }
        if (wantShot) {
            boolean useSom = som && !clean && !boxes.isEmpty();
            try {
                shotPix = null;
                out.put("screenshot", screenshotBase64(900, 1600, 72, !clean && grid && !useSom, useSom ? boxes : null, !clean));
                out.put("som", useSom);
                out.put("grid", !clean && grid && !useSom);
                String px = shotPix;
                if (px != null) { out.put("pix", px); lastPix = px; lastPixSig = s.sig; lastPixAt = SystemClock.uptimeMillis(); }
                lastShotPkg = s.pkg; obsSinceShot = 0;
            } catch (Exception e) {
                out.put("shotError", String.valueOf(e.getMessage()));
            }
        } else obsSinceShot++;
        return out;
    }
    /** 兼容旧调用：截图只有带 / 不带两档。 */
    public JSONObject observe(boolean wantEls, boolean wantShot, boolean som, boolean grid, boolean clean) throws Exception {
        return observe(wantEls, wantShot ? SHOT_YES : SHOT_NO, som, grid, clean, null);
    }

    /** 只算当前画面签名（不刷新编号），用于判断动作前后画面变没变。 */
    public String quickSig() { try { return collect().sig; } catch (Exception e) { return null; } }
    public String lastSig() { return lastSig; }
    /**
     * 动作前的画面指纹：最近一次带截图的观察之后元素签名没变（sigNow 对得上）、且不超过 60 秒才算数；
     * 否则返回 null——不拿一张早已过时的图去比。
     */
    public String pixIfFresh(String sigNow) {
        String p = lastPix, ps = lastPixSig;
        if (p == null || sigNow == null || !sigNow.equals(ps)) return null;
        return SystemClock.uptimeMillis() - lastPixAt < 60_000 ? p : null;
    }
    /** 画面指纹：缩成 17×16 灰度，比较左右相邻像素 → 256 位（hex 64 字）。平坦区留一点死区，免得渲染噪声乱翻位。 */
    static String dHash(Bitmap src) {
        Bitmap t = null;
        try {
            t = Bitmap.createScaledBitmap(src, 17, 16, true);
            int[] px = new int[17 * 16];
            t.getPixels(px, 0, 17, 0, 0, 17, 16);
            StringBuilder sb = new StringBuilder(64);
            int nib = 0, nb = 0;
            for (int y = 0; y < 16; y++) {
                for (int x = 0; x < 16; x++) {
                    int a = luma(px[y * 17 + x]), b = luma(px[y * 17 + x + 1]);
                    nib = (nib << 1) | (a - b > 2 ? 1 : 0);
                    if (++nb == 4) { sb.append(Character.forDigit(nib, 16)); nib = 0; nb = 0; }
                }
            }
            return sb.toString();
        } catch (Exception e) {
            return null;
        } finally {
            if (t != null && t != src) { try { t.recycle(); } catch (Exception ignored) {} }
        }
    }
    private static int luma(int c) { return (((c >> 16) & 0xff) * 299 + ((c >> 8) & 0xff) * 587 + (c & 0xff) * 114) / 1000; }
    /** 两个指纹差几位；对不上（任一为空 / 长度不同）返回 -1。 */
    static int pixDistance(String a, String b) {
        if (a == null || b == null || a.length() != b.length()) return -1;
        int d = 0;
        for (int i = 0; i < a.length(); i++) {
            int x = Character.digit(a.charAt(i), 16), y = Character.digit(b.charAt(i), 16);
            if (x < 0 || y < 0) return -1;
            d += Integer.bitCount(x ^ y);
        }
        return d;
    }

    /** 当前前台应用窗口的包名（open_app 等它真的到前台）。 */
    public String foregroundPkg() {
        try {
            List<AccessibilityWindowInfo> ws = getWindows();
            String top = null;
            if (ws != null) {
                for (AccessibilityWindowInfo w : ws) {
                    if (w == null || w.getType() != AccessibilityWindowInfo.TYPE_APPLICATION) continue;
                    AccessibilityNodeInfo r = w.getRoot();
                    if (r == null || r.getPackageName() == null) continue;
                    String p = r.getPackageName().toString();
                    if (w.isActive() || w.isFocused()) return p;
                    if (top == null) top = p;
                }
            }
            if (top != null) return top;
            AccessibilityNodeInfo root = getRootInActiveWindow();
            return root != null && root.getPackageName() != null ? root.getPackageName().toString() : "";
        } catch (Exception e) { return ""; }
    }
    /** 所有应用窗口的包名（分屏时两个 app 都算「在前台」）。 */
    public List<String> appWindowPkgs() {
        List<String> out = new ArrayList<>();
        try {
            List<AccessibilityWindowInfo> ws = getWindows();
            if (ws != null) for (AccessibilityWindowInfo w : ws) {
                if (w == null || w.getType() != AccessibilityWindowInfo.TYPE_APPLICATION) continue;
                AccessibilityNodeInfo r = w.getRoot();
                if (r != null && r.getPackageName() != null) out.add(r.getPackageName().toString());
            }
        } catch (Exception ignored) {}
        return out;
    }

    private static String str(CharSequence c) { return c == null ? "" : c.toString().trim().replace('\n', ' '); }
    /** 节点自己的文字：可见文字优先，其次无障碍描述；密码框不读；空输入框把提示语当文字报上来的算空。 */
    private static String ownText(AccessibilityNodeInfo n) {
        String text = n.isPassword() ? "" : str(n.getText());
        if (!text.isEmpty() && Build.VERSION.SDK_INT >= 26 && text.equals(str(n.getHintText()))) text = "";
        return !text.isEmpty() ? text : str(n.getContentDescription());
    }
    private static String clip(String s, int n) { return s == null ? "" : (s.length() > n ? s.substring(0, n) + "…" : s); }
    private static String shortCls(CharSequence cls) {
        if (cls == null) return "";
        String s = cls.toString();
        int dot = s.lastIndexOf('.');
        return dot >= 0 ? s.substring(dot + 1) : s;
    }

    // ———————————————————————— 按编号取元素（带新鲜度核对）————————————————————————
    private NodeRec rec(int i) throws Exception {
        synchronized (gens) {
            for (int k = gens.size() - 1; k >= 0; k--) for (NodeRec r : gens.get(k).recs) if (r.ref == i) return r;
        }
        throw new Exception("编号 " + i + " 已过期或不存在（只认最近三次画面里的编号）——请先看画面拿最新编号");
    }
    private static String desc(int i, NodeRec r) { return "[" + i + "]" + (r.label.isEmpty() ? "" : "「" + r.label + "」"); }
    /** 核对编号 i 对应的元素还在、内容没变，返回它现在的位置。 */
    private Rect freshBounds(int i, NodeRec r) throws Exception {
        AccessibilityNodeInfo n = r.node;
        if (n == null) return new Rect(r.bounds);
        boolean alive;
        try { alive = n.refresh(); } catch (Exception e) { alive = false; }
        if (!alive) throw new Exception(desc(i, r) + " 已经不在画面上了（页面变了）——请重新看画面再操作");
        // 内容核对只对「不该自己变」的元素做：输入框打字后文字本来就会变，不算被复用。
        String now = ownText(n);
        if (!r.editable && !r.own.isEmpty() && !now.isEmpty() && !clip(now, 80).equals(r.own))
            throw new Exception(desc(i, r) + " 现在变成了「" + clip(now, 40) + "」（列表滚动/刷新了）——请重新看画面再操作");
        Rect b = new Rect(); n.getBoundsInScreen(b);
        if (b.width() <= 0 || b.height() <= 0) throw new Exception(desc(i, r) + " 现在不可见了——请重新看画面");
        return b;
    }
    /** 目标点：元素中心，但夹在屏幕内（元素一半在屏外时点可见那部分的中心）。 */
    private float[] centerOnScreen(Rect b) {
        int[] wh = realWH();
        Rect v = new Rect(b);
        if (!v.intersect(0, 0, wh[0], wh[1])) v = b;
        return new float[] { v.exactCenterX(), v.exactCenterY() };
    }
    public Rect boundsOfIndex(int i) { try { return rec(i).bounds; } catch (Exception e) { return null; } }
    public AccessibilityNodeInfo nodeOfIndex(int i) { try { return rec(i).node; } catch (Exception e) { return null; } }
    /** 编号对应的元素此刻在屏幕上的位置（核对过它还在、没变）；找不到抛异常。 */
    public Rect freshBoundsOf(int i) throws Exception { return freshBounds(i, rec(i)); }

    // ———————————————————————— 点按 / 手势 ————————————————————————
    /** 一次点按的落点：先定位（外壳据此让路、画反馈），再动手。 */
    static final class Tap {
        String desc = ""; Rect bounds; float x, y; AccessibilityNodeInfo node;
        String via = "gesture"; String covered;
    }
    /** 按编号定位：核对元素还在、没变，取它可见部分的中心。 */
    public Tap locate(int i) throws Exception {
        NodeRec r = rec(i);
        Rect b = freshBounds(i, r);
        float[] c = centerOnScreen(b);
        Tap t = new Tap();
        t.desc = desc(i, r); t.bounds = b; t.x = c[0]; t.y = c[1]; t.node = r.node;
        return t;
    }
    /** 按可见文字定位：所有窗口里找，上层优先；精确 > 包含；有歧义报错并列出候选。 */
    public Tap locateText(String text) throws Exception {
        String key = text == null ? "" : text.trim().toLowerCase();
        if (key.isEmpty()) throw new Exception("没给文字");
        Snap s = collect();
        List<Elem> exact = new ArrayList<>(), contains = new ArrayList<>();
        for (Elem e : s.elems) {
            String l = e.label().toLowerCase();
            if (l.isEmpty()) continue;
            if (l.equals(key) || e.own.toLowerCase().equals(key)) exact.add(e);
            else if (l.contains(key)) contains.add(e);
        }
        List<Elem> hits = !exact.isEmpty() ? exact : contains;
        // 同名里优先可点的
        List<Elem> clickableHits = new ArrayList<>();
        for (Elem e : hits) if (!e.textOnly) clickableHits.add(e);
        if (!clickableHits.isEmpty()) hits = clickableHits;
        if (hits.isEmpty()) throw new Exception("画面上没找到「" + text + "」——请先看画面");
        if (hits.size() > 1) {
            StringBuilder sb = new StringBuilder("「" + text + "」匹配到 " + hits.size() + " 处：");
            for (int k = 0; k < Math.min(5, hits.size()); k++) { Elem e = hits.get(k); sb.append(" 「").append(e.label()).append("」@").append(e.b.left).append(',').append(e.b.top); }
            throw new Exception(sb.append("——请看画面后按编号点").toString());
        }
        Elem e = hits.get(0);
        float[] c = centerOnScreen(e.b);
        Tap t = new Tap();
        t.desc = "「" + e.label() + "」"; t.bounds = e.b; t.x = c[0]; t.y = c[1]; t.node = e.node;
        return t;
    }
    public Tap locateXY(double x, double y, String desc) {
        Tap t = new Tap();
        t.x = rx(x); t.y = ry(y); t.desc = desc;
        return t;
    }
    /**
     * 在定位好的落点上点 / 长按。落点被上层窗口（别的 app 的浮层、弹出的通知、键盘）盖住时，手势会落到那一层上：
     * 元素自己接受点击就改走它的点击动作（不要求它在最上层）；不接受就照常发手势，并把「可能被盖住」带回去。
     */
    public void tapAt(Tap t, boolean longPress, int durMs) throws Exception {
        String cover = t.node != null ? coveredBy(t.node, t.x, t.y) : null;
        if (cover != null) {
            t.covered = cover;
            AccessibilityNodeInfo c = actionable(t.node, longPress);
            boolean done = false;
            try { done = c != null && c.performAction(longPress ? AccessibilityNodeInfo.ACTION_LONG_CLICK : AccessibilityNodeInfo.ACTION_CLICK); } catch (Exception ignored) {}
            if (done) { t.via = "action"; return; }
        }
        int d = Math.max(450, durMs);
        boolean ok = longPress ? gesture(tapPath(t.x, t.y, d), d + 1500L) : gesture(tapPath(t.x, t.y, 60), 1500);
        if (!ok && !longPress && t.node != null) {   // 手势被取消（极少数界面）→ 退无障碍点击
            try { ok = t.node.performAction(AccessibilityNodeInfo.ACTION_CLICK); if (ok) t.via = "action"; } catch (Exception ignored) {}
        }
        if (!ok) throw new Exception((longPress ? "长按 " : "点按 ") + t.desc + " 被系统拒绝");
    }
    private AccessibilityNodeInfo actionable(AccessibilityNodeInfo n, boolean longPress) {
        AccessibilityNodeInfo cur = n; int up = 0;
        while (cur != null && up < 8) {
            if (longPress ? cur.isLongClickable() : cur.isClickable()) return cur;
            cur = cur.getParent(); up++;
        }
        return null;
    }
    /** 落点上方有没有别的窗口盖着；有就返回那一层的名字，没有返回 null。自己的悬浮层不算（动手时触层已收起）。 */
    private String coveredBy(AccessibilityNodeInfo node, float x, float y) {
        try {
            AccessibilityWindowInfo mine = node.getWindow();
            if (mine == null) return null;
            int layer = mine.getLayer(), px = Math.round(x), py = Math.round(y);
            List<AccessibilityWindowInfo> ws = getWindows();
            if (ws == null) return null;
            String self = getPackageName();
            for (AccessibilityWindowInfo w : ws) {
                if (w == null || w.getId() == mine.getId() || w.getLayer() <= layer) continue;
                int type = w.getType();
                if (type == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY || type == 5 || type == 6) continue;
                Rect b = new Rect(); w.getBoundsInScreen(b);
                if (!b.contains(px, py)) continue;
                if (type == AccessibilityWindowInfo.TYPE_INPUT_METHOD) return "键盘";
                AccessibilityNodeInfo root = null;
                try { root = w.getRoot(); } catch (Exception ignored) {}
                String pkg = root != null && root.getPackageName() != null ? root.getPackageName().toString() : "";
                if (self.equals(pkg)) continue;
                CharSequence title = Build.VERSION.SDK_INT >= 24 ? w.getTitle() : null;
                return title != null && title.length() > 0 ? clip(title.toString(), 24) : (pkg.isEmpty() ? "系统窗口" : pkg);
            }
        } catch (Exception ignored) {}
        return null;
    }
    // 坐标解析：值在 [0,1] 视为屏幕比例，否则当像素。比例按【真实物理屏尺寸】(getRealMetrics，与截图一致) 映射。
    private int[] realWH() {
        try {
            DisplayMetrics dm = new DisplayMetrics();
            WindowManager wm = (WindowManager) getSystemService(WINDOW_SERVICE);
            wm.getDefaultDisplay().getRealMetrics(dm);
            if (dm.widthPixels > 0 && dm.heightPixels > 0) return new int[] { dm.widthPixels, dm.heightPixels };
        } catch (Exception ignored) {}
        DisplayMetrics d = getResources().getDisplayMetrics();
        return new int[] { d.widthPixels, d.heightPixels };
    }
    public int[] screenWH() { return realWH(); }
    private float rx(double v) { return (v >= 0 && v <= 1.0) ? (float) (v * realWH()[0]) : (float) v; }
    private float ry(double v) { return (v >= 0 && v <= 1.0) ? (float) (v * realWH()[1]) : (float) v; }
    /** 0–1 比例或像素 → 屏幕像素。 */
    public float[] px(double x, double y) { return new float[] { rx(x), ry(y) }; }
    /** 沿直线划（像素）。 */
    public boolean swipePx(float x1, float y1, float x2, float y2, int dur) {
        Path p = new Path(); p.moveTo(Math.max(0, x1), Math.max(0, y1)); p.lineTo(Math.max(0, x2), Math.max(0, y2));
        int d = Math.max(1, dur);
        GestureDescription g = new GestureDescription.Builder()
                .addStroke(new GestureDescription.StrokeDescription(p, 0, d)).build();
        return gesture(g, d + 1500L);
    }
    /** 一次滚动要划的那一笔（像素）和被滚区域的描述。 */
    static final class ScrollPlan { String what; float x1, y1, x2, y2; }
    /**
     * 滚动一块区域：index 给了就滚那块（清单里的可滚区域），否则挑画面里最大的可滚区域（上层窗口优先）；
     * 一个可滚区域都没有（微信这类读不到元素的）才退回整屏中间。
     */
    public ScrollPlan planScroll(String dir, float amount, int index) throws Exception {
        Rect area; ScrollPlan sp = new ScrollPlan();
        if (index >= 0) {
            NodeRec r = rec(index);
            area = freshBounds(index, r);
            sp.what = desc(index, r) + " @" + area.left + "," + area.top + "," + area.right + "," + area.bottom;
        } else {
            Snap s = collect();
            Elem best = null; long bestArea = 0; int bestWin = Integer.MAX_VALUE;
            for (Elem e : s.elems) {
                if (!e.scrollable) continue;
                long a = (long) e.b.width() * e.b.height();
                if (e.win < bestWin || (e.win == bestWin && a > bestArea)) { best = e; bestArea = a; bestWin = e.win; }
            }
            if (best != null) {
                area = best.b;
                sp.what = "最大的可滚区域" + (best.label().isEmpty() ? "" : "「" + best.label() + "」") + " @" + area.left + "," + area.top + "," + area.right + "," + area.bottom;
            } else {
                int[] wh = realWH();
                area = new Rect(0, (int) (wh[1] * 0.12), wh[0], (int) (wh[1] * 0.88));
                sp.what = "整屏（没读到可滚区域）";
            }
        }
        float a = Math.max(0.1f, Math.min(amount, 0.9f));
        float cx = area.exactCenterX(), cy = area.exactCenterY();
        float halfH = area.height() * a * 0.4f, halfW = area.width() * a * 0.4f;
        sp.x1 = sp.x2 = cx; sp.y1 = sp.y2 = cy;
        switch (dir) {
            case "down":  sp.y1 = cy + halfH; sp.y2 = cy - halfH; break;   // 看下面 = 手指上划
            case "up":    sp.y1 = cy - halfH; sp.y2 = cy + halfH; break;
            case "left":  sp.x1 = cx + halfW; sp.x2 = cx - halfW; break;
            case "right": sp.x1 = cx - halfW; sp.x2 = cx + halfW; break;
            default: throw new Exception("方向只能 up/down/left/right");
        }
        return sp;
    }
    /** 拖动：先在起点按住 holdMs（让 app 认出这是拖不是划），再挪到终点。 */
    public boolean dragPx(float x1, float y1, float x2, float y2, int holdMs, int durMs) {
        int hold = Math.max(120, holdMs), dur = Math.max(120, durMs);
        if (Build.VERSION.SDK_INT < 26) return swipePx(x1, y1, x2, y2, hold + dur);
        Path p0 = new Path(); p0.moveTo(Math.max(0, x1), Math.max(0, y1));
        GestureDescription.StrokeDescription s0 = new GestureDescription.StrokeDescription(p0, 0, hold, true);
        if (!gesture(new GestureDescription.Builder().addStroke(s0).build(), hold + 1500L)) return false;
        Path p1 = new Path(); p1.moveTo(Math.max(0, x1), Math.max(0, y1)); p1.lineTo(Math.max(0, x2), Math.max(0, y2));
        GestureDescription.StrokeDescription s1 = s0.continueStroke(p1, 0, dur, false);
        return gesture(new GestureDescription.Builder().addStroke(s1).build(), dur + 1500L);
    }
    /** 双指缩放：scale > 1 两指张开（放大），< 1 捏合（缩小）。返回两指各自的起止点 {ax1,ay1,ax2,ay2,bx1,by1,bx2,by2}，手势没发出去返回 null。 */
    public float[] pinchPx(float cx, float cy, float scale, int durMs) {
        int[] wh = realWH();
        float near = Math.min(wh[0], wh[1]) * 0.09f;
        float k = Math.max(1.3f, Math.min(4f, scale >= 1 ? scale : 1f / Math.max(0.05f, scale)));
        float far = Math.min(near * k, Math.min(cx, wh[0] - cx) - 24);
        if (far <= near + 8) return null;
        float d0 = scale >= 1 ? near : far, d1 = scale >= 1 ? far : near;
        int dur = Math.max(150, durMs);
        Path a = new Path(); a.moveTo(cx - d0, cy); a.lineTo(cx - d1, cy);
        Path b = new Path(); b.moveTo(cx + d0, cy); b.lineTo(cx + d1, cy);
        GestureDescription g = new GestureDescription.Builder()
                .addStroke(new GestureDescription.StrokeDescription(a, 0, dur))
                .addStroke(new GestureDescription.StrokeDescription(b, 0, dur)).build();
        return gesture(g, dur + 1500L) ? new float[] { cx - d0, cy, cx - d1, cy, cx + d0, cy, cx + d1, cy } : null;
    }
    private GestureDescription tapPath(float x, float y, int durMs) {
        Path p = new Path(); p.moveTo(Math.max(0, x), Math.max(0, y));
        return new GestureDescription.Builder()
                .addStroke(new GestureDescription.StrokeDescription(p, 0, durMs)).build();
    }
    private boolean gesture(GestureDescription g, long timeoutMs) {
        final CountDownLatch latch = new CountDownLatch(1);
        final boolean[] ok = { false };
        // 外壳的触层先收起：注入的手势和真手指一样，会落到最上面那个可触摸的窗口上
        FloatingShellService.gestureGuard(true);
        long now = SystemClock.uptimeMillis();
        ownFrom = now; ownUntil = now + timeoutMs;
        try {
            boolean dispatched = dispatchGesture(g, new GestureResultCallback() {
                @Override public void onCompleted(GestureDescription d) { ok[0] = true; latch.countDown(); }
                @Override public void onCancelled(GestureDescription d) { ok[0] = false; latch.countDown(); }
            }, main);
            if (!dispatched) return false;
            try { latch.await(timeoutMs, TimeUnit.MILLISECONDS); } catch (InterruptedException e) { return false; }
            return ok[0];
        } finally {
            ownUntil = SystemClock.uptimeMillis() + 250;
            FloatingShellService.gestureGuard(false);
        }
    }
    /** 外壳触层报来「屏幕上有一下触摸落在别处」：不在我们自己发手势的那一段里，就是用户自己碰的。 */
    public void noteOutsideTouch() {
        long now = SystemClock.uptimeMillis();
        if (now < ownFrom - 80 || now > ownUntil) userTouchAt = now;
    }
    public long userTouchAt() { return userTouchAt; }

    // ———————————————————————— 等到条件成立 ————————————————————————
    /** 画面上（任一窗口）有没有看得见的、文字含 key 的元素（不分大小写）。 */
    public boolean screenHas(String key) {
        if (key == null || key.isEmpty()) return false;
        try {
            List<AccessibilityWindowInfo> ws = getWindows();
            if (ws != null) for (AccessibilityWindowInfo w : ws) {
                if (w == null) continue;
                int type = w.getType();
                if (type == AccessibilityWindowInfo.TYPE_INPUT_METHOD || type == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY) continue;
                AccessibilityNodeInfo root = null;
                try { root = w.getRoot(); } catch (Exception ignored) {}
                if (root == null) continue;
                List<AccessibilityNodeInfo> hits = root.findAccessibilityNodeInfosByText(key);
                if (hits != null) for (AccessibilityNodeInfo n : hits) if (n != null && n.isVisibleToUser()) return true;
            }
        } catch (Exception ignored) {}
        return false;
    }
    /** 等到：出现 text、gone 消失、前台（含分屏的任一侧）包名含 pkg。给了几项就几项都要成立。返回 {耗时 ms, 成立 1/0}。 */
    public long[] waitFor(String text, String gone, String pkg, long timeoutMs) {
        long t0 = SystemClock.uptimeMillis();
        String t = text == null ? "" : text.trim(), g = gone == null ? "" : gone.trim(), p = pkg == null ? "" : pkg.trim().toLowerCase();
        while (true) {
            boolean ok = (t.isEmpty() || screenHas(t)) && (g.isEmpty() || !screenHas(g));
            if (ok && !p.isEmpty()) {
                ok = false;
                for (String x : appWindowPkgs()) if (x.toLowerCase().contains(p)) { ok = true; break; }
            }
            long el = SystemClock.uptimeMillis() - t0;
            if (ok) return new long[] { el, 1 };
            if (el >= timeoutMs) return new long[] { el, 0 };
            try { Thread.sleep(200); } catch (InterruptedException e) { return new long[] { el, 0 }; }
        }
    }

    // ———————————————————————— 输入 ————————————————————————
    /** 当前聚焦的输入框（所有窗口里找）。 */
    public AccessibilityNodeInfo focusedInput() {
        try {
            List<AccessibilityWindowInfo> ws = getWindows();
            if (ws != null) for (AccessibilityWindowInfo w : ws) {
                if (w == null || w.getType() == AccessibilityWindowInfo.TYPE_INPUT_METHOD) continue;
                AccessibilityNodeInfo r = w.getRoot();
                if (r == null) continue;
                AccessibilityNodeInfo f = r.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
                if (f != null) return f;
            }
            AccessibilityNodeInfo root = getRootInActiveWindow();
            return root == null ? null : root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
        } catch (Exception e) { return null; }
    }
    public boolean setText(AccessibilityNodeInfo node, String text, boolean clear) {
        if (node == null) return false;
        try {
            String val = text == null ? "" : text;
            if (!clear) { String ex = readText(node); if (ex != null) val = ex + val; }
            Bundle b = new Bundle();
            b.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, val);
            return node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, b);
        } catch (Exception e) { return false; }
    }
    /** 回读输入框的内容（null=读不到：密码框/节点已失效）。空输入框报上来的提示语当作空。 */
    public String readText(AccessibilityNodeInfo node) {
        if (node == null) return null;
        try {
            if (!node.refresh()) return null;
            if (node.isPassword()) return null;
            String t = node.getText() == null ? "" : node.getText().toString();
            if (Build.VERSION.SDK_INT >= 26) {
                CharSequence h = node.getHintText();
                if (h != null && t.equals(h.toString())) return "";
            }
            return t;
        } catch (Exception e) { return null; }
    }
    /** 对输入框按「回车/搜索/发送」（安卓 11+ 的 ACTION_IME_ENTER；app 不接就返回 false）。 */
    public boolean imeEnter(AccessibilityNodeInfo node) {
        if (node == null || Build.VERSION.SDK_INT < 30) return false;
        try { return node.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.getId()); }
        catch (Exception e) { return false; }
    }

    // ———————————————————————— 全局键 ————————————————————————
    public boolean global(String key) {
        int a;
        switch (key == null ? "" : key) {
            case "back": a = GLOBAL_ACTION_BACK; break;
            case "home": a = GLOBAL_ACTION_HOME; break;
            case "recents": a = GLOBAL_ACTION_RECENTS; break;
            case "notifications": a = GLOBAL_ACTION_NOTIFICATIONS; break;
            default: return false;
        }
        return performGlobalAction(a);
    }

    // ———————————————————————— 截图（API30+）————————————————————————
    // boxes：Set-of-Mark 编号框（[编号, l, t, r, b, 是否纯滚动区]，屏幕像素）；grid：满屏网格；rulers：四边 0–100 刻度。
    // 限频重试：takeScreenshot 每秒最多 1 张，撞上就等 1.1s 再试一次。
    public String screenshotBase64(int maxW, int maxH, int quality, boolean grid, List<int[]> boxes, boolean rulers) throws Exception {
        // takeScreenshot 截的是合成屏，会带上外壳：先让外壳隐去一帧，截完再回来（外壳把这一下画成取景的快门）
        FloatingShellService.captureBegin();
        try {
            Exception last = null;
            for (int attempt = 0; attempt < 2; attempt++) {
                try { return shotOnce(maxW, maxH, quality, grid, boxes, rulers); }
                catch (Exception e) {
                    last = e;
                    if (e.getMessage() != null && e.getMessage().contains("太频繁")) { Thread.sleep(1100); continue; }
                    throw e;
                }
            }
            throw last;
        } finally {
            FloatingShellService.captureEnd();
        }
    }
    /** 兼容旧调用：只要网格/干净截图。 */
    public String screenshotBase64(int maxW, int quality, boolean grid) throws Exception {
        return screenshotBase64(maxW, 1600, quality, grid, null, grid);
    }
    private String shotOnce(int maxW, int maxH, int quality, boolean grid, List<int[]> boxes, boolean rulers) throws Exception {
        if (Build.VERSION.SDK_INT < 30) throw new Exception("截图需要安卓 11 及以上");
        final CountDownLatch latch = new CountDownLatch(1);
        final String[] out = { null };
        final Exception[] err = { null };
        takeScreenshot(android.view.Display.DEFAULT_DISPLAY, getMainExecutor(), new TakeScreenshotCallback() {
            @Override public void onSuccess(ScreenshotResult sr) {
                Bitmap bm = null, copy = null, scaled = null;
                try {
                    bm = Bitmap.wrapHardwareBuffer(sr.getHardwareBuffer(), sr.getColorSpace());
                    if (bm == null) throw new Exception("截图位图为空");
                    copy = bm.copy(Bitmap.Config.ARGB_8888, false);
                    int w = copy.getWidth(), h = copy.getHeight();
                    float scale = Math.min(1f, Math.min(maxW > 0 ? (float) maxW / w : 1f, maxH > 0 ? (float) maxH / h : 1f));
                    scaled = scale < 1f ? Bitmap.createScaledBitmap(copy, Math.round(w * scale), Math.round(h * scale), true) : copy;
                    shotPix = dHash(scaled);   // 画框之前的干净画面
                    Bitmap enc = scaled;
                    if (grid || rulers || (boxes != null && !boxes.isEmpty())) {
                        Bitmap g = scaled.copy(Bitmap.Config.ARGB_8888, true);
                        if (g != null) {
                            Canvas c = new Canvas(g);
                            if (boxes != null && !boxes.isEmpty()) drawBoxes(c, g.getWidth(), boxes, (float) g.getWidth() / w);
                            if (grid) drawGrid(c, g.getWidth(), g.getHeight());
                            if (rulers) drawRulers(c, g.getWidth(), g.getHeight());
                            enc = g;
                        }
                    }
                    ByteArrayOutputStream bo = new ByteArrayOutputStream();
                    enc.compress(Bitmap.CompressFormat.JPEG, quality, bo);
                    if (enc != scaled) enc.recycle();
                    out[0] = Base64.encodeToString(bo.toByteArray(), Base64.NO_WRAP);
                } catch (Exception e) { err[0] = e; }
                finally {
                    try { if (scaled != null && scaled != copy) scaled.recycle(); } catch (Exception ignored) {}
                    try { if (copy != null) copy.recycle(); } catch (Exception ignored) {}
                    try { if (bm != null) bm.recycle(); } catch (Exception ignored) {}
                    try { sr.getHardwareBuffer().close(); } catch (Exception ignored) {}
                    latch.countDown();
                }
            }
            @Override public void onFailure(int errorCode) {
                String why;
                switch (errorCode) {
                    case 2: why = "无障碍没有截图权限（把无障碍开关关掉再打开一次）"; break;
                    case 3: why = "截图太频繁（限每秒 1 张）"; break;
                    case 4: why = "这个页面禁止截屏（FLAG_SECURE，常见于支付/银行/部分微信页面）"; break;
                    default: why = "截图失败 code=" + errorCode;
                }
                err[0] = new Exception(why); latch.countDown();
            }
        });
        if (!latch.await(8, TimeUnit.SECONDS)) throw new Exception("截图超时");
        if (err[0] != null) throw err[0];
        return out[0];
    }

    private static final int[] PALETTE = { 0xFFE53935, 0xFF1E88E5, 0xFF43A047, 0xFFFB8C00, 0xFF8E24AA, 0xFF00ACC1 };
    /** Set-of-Mark：每个可交互元素画一个细框 + 左上角编号签。纯滚动区只画虚一点的框，不抢眼。 */
    private void drawBoxes(Canvas c, int imgW, List<int[]> boxes, float s) {
        try {
            Paint line = new Paint(Paint.ANTI_ALIAS_FLAG);
            line.setStyle(Paint.Style.STROKE);
            float sw = Math.max(1.5f, imgW / 450f);
            Paint tag = new Paint(Paint.ANTI_ALIAS_FLAG);
            Paint txt = new Paint(Paint.ANTI_ALIAS_FLAG);
            txt.setColor(Color.WHITE); txt.setFakeBoldText(true);
            float ts = Math.max(13f, imgW / 58f);
            txt.setTextSize(ts);
            for (int[] b : boxes) {
                int idx = b[0];
                float l = b[1] * s, t = b[2] * s, r = b[3] * s, btm = b[4] * s;
                int col = PALETTE[idx % PALETTE.length];
                boolean scrollOnly = b[5] == 1;
                line.setColor(scrollOnly ? (col & 0x00FFFFFF) | 0x66000000 : col);
                line.setStrokeWidth(scrollOnly ? sw * 0.7f : sw);
                c.drawRect(l, t, r, btm, line);
                String label = String.valueOf(idx);
                float tw = txt.measureText(label) + ts * 0.5f, th = ts * 1.15f;
                float tx = l, ty = t;
                if (btm - t < th * 1.6f && t - th >= 0) ty = t - th;   // 框太矮 → 编号签放框上方
                tag.setColor((col & 0x00FFFFFF) | 0xE6000000);
                c.drawRect(tx, ty, tx + tw, ty + th, tag);
                c.drawText(label, tx + ts * 0.25f, ty + th - ts * 0.28f, txt);
            }
        } catch (Exception ignored) {}
    }
    /** 满屏网格：每 10% 一条，50% 加重（读不到元素时看图定位用）。 */
    private void drawGrid(Canvas c, int w, int h) {
        try {
            Paint line = new Paint(Paint.ANTI_ALIAS_FLAG);
            line.setStrokeWidth(Math.max(1f, w / 700f));
            for (int p = 10; p <= 90; p += 10) {
                float x = w * p / 100f, y = h * p / 100f;
                line.setColor(p == 50 ? 0x99FF1744 : 0x55FF1744);
                c.drawLine(x, 0, x, h, line);
                c.drawLine(0, y, w, y, line);
            }
        } catch (Exception ignored) {}
    }
    /** 四边刻度：上边标 x、左边标 y（0–100），短刻度线，不遮内容。 */
    private void drawRulers(Canvas c, int w, int h) {
        try {
            Paint tick = new Paint(Paint.ANTI_ALIAS_FLAG);
            tick.setColor(0xCCFF1744); tick.setStrokeWidth(Math.max(1.5f, w / 500f));
            Paint txt = new Paint(Paint.ANTI_ALIAS_FLAG);
            txt.setTextSize(Math.max(13f, w / 50f)); txt.setFakeBoldText(true);
            float len = Math.max(8f, w / 60f);
            for (int p = 10; p <= 90; p += 10) {
                float x = w * p / 100f, y = h * p / 100f;
                c.drawLine(x, 0, x, len, tick); c.drawLine(x, h - len, x, h, tick);
                c.drawLine(0, y, len, y, tick); c.drawLine(w - len, y, w, y, tick);
                String s = String.valueOf(p);
                label(c, txt, s, x + 3, len + txt.getTextSize());
                label(c, txt, s, len + 3, y + txt.getTextSize() * 0.35f);
            }
        } catch (Exception ignored) {}
    }
    private void label(Canvas c, Paint txt, String s, float x, float y) {
        txt.setStyle(Paint.Style.STROKE); txt.setStrokeWidth(Math.max(2f, txt.getTextSize() / 6f)); txt.setColor(0xCC000000);
        c.drawText(s, x, y, txt);
        txt.setStyle(Paint.Style.FILL); txt.setColor(Color.WHITE);
        c.drawText(s, x, y, txt);
    }

    // ———————————————————————— IME 直接切换（安卓 13+，不弹选择器）————————————————————————
    public boolean switchIme(String imeId) {
        try {
            if (Build.VERSION.SDK_INT >= 33 && imeId != null && !imeId.isEmpty()) {
                return getSoftKeyboardController().switchToInputMethod(imeId);
            }
        } catch (Exception ignored) {}
        return false;
    }

    // ———————————————————————— IME 选择器自动点（API<33 兜底）————————————————————————
    public boolean tapInImePicker(String label, int timeoutMs) {
        if (label == null || label.isEmpty()) return false;
        long end = System.currentTimeMillis() + Math.max(500, timeoutMs);
        while (System.currentTimeMillis() < end) {
            try {
                AccessibilityNodeInfo root = getRootInActiveWindow();
                AccessibilityNodeInfo hit = root == null ? null : findNodeByText(root, label, 0);
                if (hit != null) {
                    AccessibilityNodeInfo c = clickableSelfOrAncestor(hit);
                    if (c != null && c.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return true;
                    Rect r = new Rect(); hit.getBoundsInScreen(r);
                    if (r.width() > 0 && r.height() > 0) return gesture(tapPath(r.exactCenterX(), r.exactCenterY(), 60), 1500);
                }
                Thread.sleep(150);
            } catch (Exception ignored) {}
        }
        return false;
    }
    private AccessibilityNodeInfo findNodeByText(AccessibilityNodeInfo node, String key, int depth) {
        if (node == null || depth > 60) return null;
        try {
            String t = str(node.getText()), d = str(node.getContentDescription());
            if (t.contains(key) || d.contains(key)) return node;
            for (int i = 0; i < node.getChildCount(); i++) {
                AccessibilityNodeInfo r = findNodeByText(node.getChild(i), key, depth + 1);
                if (r != null) return r;
            }
        } catch (Exception ignored) {}
        return null;
    }
    private AccessibilityNodeInfo clickableSelfOrAncestor(AccessibilityNodeInfo n) {
        AccessibilityNodeInfo cur = n; int up = 0;
        while (cur != null && up < 8) { if (cur.isClickable()) return cur; cur = cur.getParent(); up++; }
        return null;
    }

    // ———————————————————————— 借无障碍挂高层级 overlay（悬浮外壳的画层与触层用）————————————————————————
    public boolean addOverlayView(View v, WindowManager.LayoutParams lp) {
        try {
            WindowManager wm = (WindowManager) getSystemService(WINDOW_SERVICE);
            if (wm == null) return false;
            wm.addView(v, lp);
            return true;
        } catch (Exception e) { return false; }
    }
    public void updateOverlayView(View v, WindowManager.LayoutParams lp) {
        try { WindowManager wm = (WindowManager) getSystemService(WINDOW_SERVICE);
            if (wm != null) wm.updateViewLayout(v, lp); } catch (Exception ignored) {}
    }
    public void removeOverlayView(View v) {
        try { WindowManager wm = (WindowManager) getSystemService(WINDOW_SERVICE);
            if (wm != null) wm.removeView(v); } catch (Exception ignored) {}
    }
}
