package com.claudebridge.app;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * 手机操控在这台手机上的两项本地设置：音量下键叫停、可操作的 app（不限制 / 按应用授权）。
 * 都存在本机——执行与弹卡都在手机上，不经服务端。缺省 = 叫停开、app 不限制。
 */
final class PcPolicy {
    private PcPolicy() {}
    private static final String SP = "bridge";
    private static final String K_ESTOP = "pcEstopKey", K_SCOPE = "pcAppScope", K_ALLOWED = "pcAllowedApps";

    private static SharedPreferences sp(Context c) { return c.getSharedPreferences(SP, Context.MODE_PRIVATE); }

    static boolean estopKey(Context c) { return sp(c).getBoolean(K_ESTOP, true); }
    static void setEstopKey(Context c, boolean on) { sp(c).edit().putBoolean(K_ESTOP, on).apply(); }

    /** "all" = 不限制；"ask" = 按应用授权。 */
    static String appScope(Context c) { return "ask".equals(sp(c).getString(K_SCOPE, "all")) ? "ask" : "all"; }
    static void setAppScope(Context c, String scope) { sp(c).edit().putString(K_SCOPE, "ask".equals(scope) ? "ask" : "all").apply(); }

    /** 「始终允许」名单：[{pkg, label}]。 */
    static JSONArray allowed(Context c) {
        try { return new JSONArray(sp(c).getString(K_ALLOWED, "[]")); } catch (Exception e) { return new JSONArray(); }
    }
    private static boolean inAllowed(Context c, String pkg) {
        JSONArray a = allowed(c);
        for (int i = 0; i < a.length(); i++) { JSONObject o = a.optJSONObject(i); if (o != null && pkg.equals(o.optString("pkg"))) return true; }
        return false;
    }
    static void allowAlways(Context c, String pkg, String label) {
        if (pkg == null || pkg.isEmpty() || inAllowed(c, pkg)) return;
        try {
            JSONArray a = allowed(c);
            JSONObject o = new JSONObject(); o.put("pkg", pkg); o.put("label", label == null || label.isEmpty() ? pkg : label);
            a.put(o);
            sp(c).edit().putString(K_ALLOWED, a.toString()).apply();
        } catch (Exception ignored) {}
    }
    static void removeAllowed(Context c, String pkg) {
        try {
            JSONArray a = allowed(c), out = new JSONArray();
            for (int i = 0; i < a.length(); i++) { JSONObject o = a.optJSONObject(i); if (o != null && !pkg.equals(o.optString("pkg"))) out.put(o); }
            sp(c).edit().putString(K_ALLOWED, out.toString()).apply();
        } catch (Exception ignored) {}
    }

    // 「本会话允许」：只在进程里记，按会话（owner）分；服务重启就没了，等于重新问一次。
    // 只留最近 40 个会话：常驻进程里会话一个接一个，不清会一直涨。
    private static final Map<String, Set<String>> session = new LinkedHashMap<String, Set<String>>(16, 0.75f, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<String, Set<String>> e) { return size() > 40; }
    };
    static synchronized void allowSession(String owner, String pkg) {
        String k = owner == null ? "" : owner;
        Set<String> s = session.get(k);
        if (s == null) { s = new HashSet<>(); session.put(k, s); }
        s.add(pkg);
    }
    private static synchronized boolean inSession(String owner, String pkg) {
        Set<String> s = session.get(owner == null ? "" : owner);
        return s != null && s.contains(pkg);
    }

    /** 这个会话现在能不能操作这个 app。不限制时恒真；bridge 自己恒真（外壳、设置页都是它）。 */
    static boolean mayOperate(Context c, String owner, String pkg) {
        if (pkg == null || pkg.isEmpty() || pkg.equals(c.getPackageName())) return true;
        if (!"ask".equals(appScope(c))) return true;
        if (inSession(owner, pkg)) return true;
        return !sensitive(pkg) && inAllowed(c, pkg);
    }

    // 支付、银行、密码管理、验证器：按应用授权时只能按会话放行，不给「始终允许」。
    private static final Pattern SENSITIVE = Pattern.compile(
            "alipay|unionpay|paypal|venmo|revolut|\\bwise\\b|wallet|\\bpay\\b|spay|\\.pay\\.|bank|icbc|\\.ccb\\.|abchina|\\.boc\\.|cmbchina|\\.cmb\\.|spdb|citic|pingan|"
          + "1password|bitwarden|keepass|lastpass|dashlane|enpass|samsungpass|authenticator|\\botp\\b|\\b2fa\\b",
            Pattern.CASE_INSENSITIVE);
    static boolean sensitive(String pkg) { return pkg != null && SENSITIVE.matcher(pkg).find(); }

    /** 设置页读的那一份（协议第 8 节）。 */
    static String json(Context c, boolean keyFilter) {
        try {
            JSONObject o = new JSONObject();
            o.put("estopKey", estopKey(c));
            o.put("keyFilter", keyFilter);
            o.put("appScope", appScope(c));
            o.put("allowed", allowed(c));
            return o.toString();
        } catch (Exception e) { return "{}"; }
    }
}
