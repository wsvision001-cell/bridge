package com.claudebridge.app;

import android.inputmethodservice.InputMethodService;
import android.os.SystemClock;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.util.TypedValue;
import android.widget.TextView;

/**
 * Bridge 隐形输入法（手机操控 Tier 3 文本注入）。
 *
 * 【为什么要它】无障碍的 ACTION_SET_TEXT 对很多 app（微信/游戏/自绘输入框）写不进去——
 * 那些输入框不接受无障碍写文本。但【任何】app 的输入框都必须通过 InputConnection 接收
 * 输入法的文字，这是 Android 输入的唯一标准通道、绕不过去。所以本 IME 用
 * getCurrentInputConnection().commitText() 一步把整串文字喂进任意输入框，彻底取代
 * 「在屏幕键盘上逐字点 coord」——那正是截图兜底操作最冗余的地方。
 *
 * 【用法】PhoneControlService.opInput 优先调 BridgeIME.instance.commit(text,clear)；
 * 仅当本 IME 是当前活跃输入法、且有输入框聚焦（getCurrentInputConnection() 非 null）时才有效，
 * 否则回退无障碍 ACTION_SET_TEXT。把当前输入法切成本 IME 由「无感自动切换」负责
 * （picker + 无障碍自动点，#165）；#164 先靠用户手动设默认验证 commitText 对微信成立。
 *
 * 【键盘 UI】故意做成隐形/极简（一行状态条）：操控期间用户不打字、不需要真键盘，
 * 也避免遮挡被操作的 app。零依赖、纯 framework（项目 useAndroidX=false）。
 */
public class BridgeIME extends InputMethodService {
    /** 供 PhoneControlService 同进程静态直调（同 BridgeAccessibilityService.instance 范式）。 */
    public static volatile BridgeIME instance;

    @Override public void onCreate() { super.onCreate(); instance = this; }
    @Override public void onDestroy() { instance = null; super.onDestroy(); }

    private TextView bar;   // 状态条：每次弹出时按当前界面语言重设文字（服务比语言切换活得久）
    private String barText() { return L.t(this, "⌨  Claude 操控中 · 文本输入", "⌨  Claude is controlling your phone · Text input"); }

    @Override public void onStartInputView(EditorInfo info, boolean restarting) {
        super.onStartInputView(info, restarting);
        if (bar != null) bar.setText(barText());
    }

    // 隐形/极简键盘：一行深色状态条，提示「Claude 操控中」，不抢占屏幕、不挡被操作 app。
    @Override public View onCreateInputView() {
        TextView tv = new TextView(this);
        bar = tv;
        tv.setText(barText());
        tv.setTextColor(0xFFE6E6E6);
        tv.setBackgroundColor(0xFF161616);
        tv.setGravity(Gravity.CENTER);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        int pad = (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, 9, getResources().getDisplayMetrics());
        tv.setPadding(0, pad, 0, pad);
        return tv;
    }

    // ———————————————————————— 供 PhoneControlService 直调 ————————————————————————

    /**
     * 一步把整串文字提交到当前聚焦的输入框。clear=true 时先尽量清空原内容。
     * 返回 false 表示本 IME 非活跃 / 没有聚焦的输入框（此时调用方回退无障碍）。
     */
    public boolean commit(String text, boolean clear) {
        InputConnection ic = getCurrentInputConnection();
        if (ic == null) return false;
        try {
            ic.beginBatchEdit();
            if (clear) {
                // 删光当前输入框：取光标前后文本长度再 deleteSurroundingText（多数输入框有效；
                // 个别 app 出于隐私不返回 before/after → 清不干净，但 commitText 仍能追加）。
                CharSequence before = ic.getTextBeforeCursor(100000, 0);
                CharSequence after = ic.getTextAfterCursor(100000, 0);
                int b = before == null ? 0 : before.length();
                int a = after == null ? 0 : after.length();
                if (b > 0 || a > 0) ic.deleteSurroundingText(b, a);
            }
            ic.commitText(text == null ? "" : text, 1);
            ic.endBatchEdit();
            return true;
        } catch (Exception e) { return false; }
    }

    /**
     * 触发编辑器动作（回车/搜索/发送/前往）。action：search/send/go/done/next，其余按 enter。
     * 先试 performEditorAction（搜索框/地址栏最灵）；没绑动作就退回发真实回车键事件。
     * 注意：微信聊天的「发送」是独立按钮、默认不绑 editorAction，这里可能无效——仍需点屏幕发送键。
     */
    public boolean submit(String action) {
        InputConnection ic = getCurrentInputConnection();
        if (ic == null) return false;
        try {
            String a = action == null ? "enter" : action.trim().toLowerCase();
            int ea = 0;
            switch (a) {
                case "search": ea = EditorInfo.IME_ACTION_SEARCH; break;
                case "send":   ea = EditorInfo.IME_ACTION_SEND; break;
                case "go":     ea = EditorInfo.IME_ACTION_GO; break;
                case "done":   ea = EditorInfo.IME_ACTION_DONE; break;
                case "next":   ea = EditorInfo.IME_ACTION_NEXT; break;
                default:       ea = 0; break;   // enter
            }
            if (ea != 0 && ic.performEditorAction(ea)) return true;
            return sendEnterKey(ic);
        } catch (Exception e) { return false; }
    }

    private boolean sendEnterKey(InputConnection ic) {
        long t = SystemClock.uptimeMillis();
        ic.sendKeyEvent(new KeyEvent(t, t, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ENTER, 0));
        ic.sendKeyEvent(new KeyEvent(t, t, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ENTER, 0));
        return true;
    }

    /** 本 IME 当前是否活跃（拿得到 InputConnection = 已是当前键盘且有输入框聚焦）。 */
    public boolean isActiveNow() { return getCurrentInputConnection() != null; }

    /**
     * 回读当前输入框的全部文字（光标前 + 光标后），用来核对 commit 真的写进去了。
     * 微信这类屏蔽无障碍读节点的 app，输入法这条连接照样读得到；返回 null = 连接不在或 app 不给读。
     */
    public String readBack() {
        InputConnection ic = getCurrentInputConnection();
        if (ic == null) return null;
        try {
            CharSequence b = ic.getTextBeforeCursor(10000, 0), a = ic.getTextAfterCursor(10000, 0);
            if (b == null && a == null) return null;
            return (b == null ? "" : b.toString()) + (a == null ? "" : a.toString());
        } catch (Exception e) { return null; }
    }

    /**
     * 切到指定输入法 id（结束操控时切回用户原来的输入法）；imeId 空=切到上一个输入法。
     * IME 自己可无障碍地切走（switchInputMethod / switchToPreviousInputMethod，API 28+），不需要权限。
     */
    public boolean switchTo(String imeId) {
        try {
            if (android.os.Build.VERSION.SDK_INT >= 28) {
                if (imeId != null && !imeId.isEmpty()) switchInputMethod(imeId);
                else switchToPreviousInputMethod();
                return true;
            }
        } catch (Exception ignored) {}
        return false;
    }
}
