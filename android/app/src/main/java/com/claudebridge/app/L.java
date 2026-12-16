package com.claudebridge.app;

import android.content.Context;
import android.content.SharedPreferences;

/**
 * 原生界面文案跟随网页的界面语言（设置 → 通用 → 语言：简体中文 / English）。
 *
 * 网页每次启动、以及用户切换语言时调 AndroidStore.setLang('zh'|'en')（见 web/src/lib/i18n.js），
 * 值存进 SharedPreferences("bridge") 的 uiLang。通知、悬浮胶囊、输入法状态条、Toast 等原生文案在
 * 【显示那一刻】现读——后台服务可能比 Activity 活得久，不能在启动时缓存。
 * 从没设过（旧前端 / 首次启动）= 简体中文，与加多语言之前逐字一致。
 *
 * 系统层面的标签（app 名、无障碍服务说明、输入法名称与子类型）不归这里管：它们由系统设置页读取，
 * 跟随【系统语言】，放在 res/values（中文，默认，与加多语言之前逐字一致）与 res/values-en（英文系统）。
 *
 * 用法：L.t(ctx, "中文原文", "English")；带数量的用 L.n(ctx, n, "{n} 个对话运行中", "{n} chat running", "{n} chats running")。
 * 发给 AI 的提示词、日志、AI 工具结果里的报错不走这里（不是界面）。
 */
final class L {
    static final String SP = "bridge";
    /** 不带 bridge- 前缀：不进 NativeStore.get/set 的通用键白名单，只能经 setLang 校验后写入。 */
    static final String KEY = "uiLang";

    private L() {}

    private static SharedPreferences sp(Context c) {
        Context app = c.getApplicationContext();
        return (app != null ? app : c).getSharedPreferences(SP, Context.MODE_PRIVATE);
    }

    /** 当前界面语言是不是英文。读不到一律按中文（默认）。 */
    static boolean en(Context c) {
        try { return "en".equals(sp(c).getString(KEY, "zh")); }
        catch (Exception e) { return false; }
    }

    /** 按界面语言二选一。 */
    static String t(Context c, String zh, String en) { return en(c) ? en : zh; }

    /** 带数量：英文按 n 取单复数，两边的 {n} 都换成数字。 */
    static String n(Context c, int n, String zh, String enOne, String enOther) {
        String s = en(c) ? (n == 1 ? enOne : enOther) : zh;
        return s.replace("{n}", String.valueOf(n));
    }

    /** 存语言偏好（只收 zh / en）。返回 true = 与之前不同（调用方据此刷新已显示的原生文案）。 */
    static boolean set(Context c, String lang) {
        if (!"zh".equals(lang) && !"en".equals(lang)) return false;
        SharedPreferences p = sp(c);
        if (lang.equals(p.getString(KEY, null))) return false;
        p.edit().putString(KEY, lang).apply();   // apply 先改内存：同进程的服务下一次读就是新值
        return true;
    }
}
