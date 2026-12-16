package com.claudebridge.app;

import android.os.Build;
import android.os.Bundle;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction;

import java.util.ArrayList;
import java.util.List;

/**
 * 元素清单里「除了点按还能做什么、现在是什么状态」那部分：状态描述、滑块数值、行列、可用动作，
 * 以及按名字执行一个元素动作。只读节点、不碰窗口，所以独立成一个文件。
 */
final class PcNodes {
    private PcNodes() {}

    /** 清单里一个元素的附加信息；没有的字段保持缺省值（不进回包）。 */
    static final class Extra {
        boolean enabled = true;
        String state = "";
        boolean hasRange; float rMin, rMax, rCur;
        int row = -1, col = -1;
        List<String> actions;
    }

    // 标准动作的 id：这些要么清单里已经用别的字段表达了（可点 / 可滚 / 输入框），要么对模型没用（焦点、无障碍焦点、剪贴板）。
    private static boolean plumbing(int id) {
        return id == AccessibilityNodeInfo.ACTION_FOCUS || id == AccessibilityNodeInfo.ACTION_CLEAR_FOCUS
                || id == AccessibilityNodeInfo.ACTION_SELECT || id == AccessibilityNodeInfo.ACTION_CLEAR_SELECTION
                || id == AccessibilityNodeInfo.ACTION_CLICK || id == AccessibilityNodeInfo.ACTION_LONG_CLICK
                || id == AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS || id == AccessibilityNodeInfo.ACTION_CLEAR_ACCESSIBILITY_FOCUS
                || id == AccessibilityNodeInfo.ACTION_NEXT_AT_MOVEMENT_GRANULARITY || id == AccessibilityNodeInfo.ACTION_PREVIOUS_AT_MOVEMENT_GRANULARITY
                || id == AccessibilityNodeInfo.ACTION_NEXT_HTML_ELEMENT || id == AccessibilityNodeInfo.ACTION_PREVIOUS_HTML_ELEMENT
                || id == AccessibilityNodeInfo.ACTION_SCROLL_FORWARD || id == AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD
                || id == AccessibilityNodeInfo.ACTION_COPY || id == AccessibilityNodeInfo.ACTION_PASTE || id == AccessibilityNodeInfo.ACTION_CUT
                || id == AccessibilityNodeInfo.ACTION_SET_SELECTION || id == AccessibilityNodeInfo.ACTION_SET_TEXT;
    }

    static Extra read(AccessibilityNodeInfo n) {
        Extra x = new Extra();
        try { x.enabled = n.isEnabled(); } catch (Exception ignored) {}
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                CharSequence s = n.getStateDescription();
                if (s != null) { String t = s.toString().trim().replace('\n', ' '); x.state = t.length() > 30 ? t.substring(0, 30) + "…" : t; }
            }
        } catch (Exception ignored) {}
        try {
            AccessibilityNodeInfo.RangeInfo r = n.getRangeInfo();
            if (r != null && r.getMax() > r.getMin()) { x.hasRange = true; x.rMin = r.getMin(); x.rMax = r.getMax(); x.rCur = r.getCurrent(); }
        } catch (Exception ignored) {}
        try {
            AccessibilityNodeInfo.CollectionItemInfo ci = n.getCollectionItemInfo();
            if (ci != null) { x.row = ci.getRowIndex(); x.col = ci.getColumnIndex(); }
        } catch (Exception ignored) {}
        try {
            List<AccessibilityAction> list = n.getActionList();
            if (list != null) for (AccessibilityAction a : list) {
                if (x.actions != null && x.actions.size() >= 4) break;
                int id = a.getId();
                String name = null;
                if (id == AccessibilityNodeInfo.ACTION_EXPAND) name = "expand";
                else if (id == AccessibilityNodeInfo.ACTION_COLLAPSE) name = "collapse";
                else if (id == AccessibilityNodeInfo.ACTION_DISMISS) name = "dismiss";
                else if (id == android.R.id.accessibilityActionSetProgress) name = "set_progress";
                else if (!plumbing(id) && a.getLabel() != null) {
                    // app 自己挂的动作（列表项上的「删除」「归档」这类）：名字原样报上去，执行时也按名字找
                    String l = a.getLabel().toString().trim();
                    if (!l.isEmpty() && l.length() <= 16) name = l;
                }
                if (name == null) continue;
                if (x.actions == null) x.actions = new ArrayList<>();
                if (!x.actions.contains(name)) x.actions.add(name);
            }
        } catch (Exception ignored) {}
        return x;
    }

    /**
     * 按名字做一个元素动作。做不了抛异常（文字给模型看）。
     * value：set_progress 的目标值；start/end：set_selection 的范围，都 < 0 = 全选。
     */
    static void perform(AccessibilityNodeInfo n, String action, double value, int start, int end) throws Exception {
        if (n == null) throw new Exception("这个元素已经不在了——请重新看画面");
        String a = action == null ? "" : action.trim();
        boolean ok;
        switch (a) {
            case "click": ok = n.performAction(AccessibilityNodeInfo.ACTION_CLICK); break;
            case "long_click": ok = n.performAction(AccessibilityNodeInfo.ACTION_LONG_CLICK); break;
            case "focus": ok = n.performAction(AccessibilityNodeInfo.ACTION_FOCUS); break;
            case "expand": ok = n.performAction(AccessibilityNodeInfo.ACTION_EXPAND); break;
            case "collapse": ok = n.performAction(AccessibilityNodeInfo.ACTION_COLLAPSE); break;
            case "dismiss": ok = n.performAction(AccessibilityNodeInfo.ACTION_DISMISS); break;
            case "scroll_forward": ok = n.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD); break;
            case "scroll_backward": ok = n.performAction(AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD); break;
            case "set_progress": {
                AccessibilityNodeInfo.RangeInfo r = n.getRangeInfo();
                if (r == null) throw new Exception("这个元素不是滑块，设不了数值");
                if (Double.isNaN(value)) throw new Exception("set_progress 需要 value（范围 " + r.getMin() + "–" + r.getMax() + "）");
                float v = (float) Math.max(r.getMin(), Math.min(r.getMax(), value));
                Bundle b = new Bundle();
                b.putFloat(AccessibilityNodeInfo.ACTION_ARGUMENT_PROGRESS_VALUE, v);
                ok = n.performAction(android.R.id.accessibilityActionSetProgress, b);
                break;
            }
            case "set_selection": {
                CharSequence t = n.getText();
                int len = t == null ? 0 : t.length();
                if (len == 0) throw new Exception("这个元素没有可选的文字");
                int s = start < 0 && end < 0 ? 0 : Math.max(0, Math.min(len, start < 0 ? 0 : start));
                int e = start < 0 && end < 0 ? len : Math.max(s, Math.min(len, end < 0 ? len : end));
                Bundle b = new Bundle();
                b.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, s);
                b.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, e);
                ok = n.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, b);
                break;
            }
            default: {
                AccessibilityAction hit = null;
                List<AccessibilityAction> list = n.getActionList();
                if (list != null) for (AccessibilityAction x : list)
                    if (x.getLabel() != null && a.equals(x.getLabel().toString().trim())) { hit = x; break; }
                if (hit == null) throw new Exception("这个元素没有「" + a + "」这个动作——看清单里它标的可用动作");
                ok = n.performAction(hit.getId());
            }
        }
        if (!ok) throw new Exception("「" + a + "」没有执行（这个元素现在不接受它）");
    }
}
