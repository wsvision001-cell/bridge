package com.claudebridge.app;

import android.content.SharedPreferences;
import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;

import java.io.ByteArrayInputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * 局域网媒体代理：https://appassets.androidplatform.net/__lan/<path>?<query> → <局域网地址>/<path>?<query>。
 *
 * 为什么要它：离线壳页面是 https 源（appassets），局域网直连是明文 http。WebView 对 fetch/XHR 只警告放行
 * （MIXED_CONTENT_ALWAYS_ALLOW），但新版 WebView（实测 157）对 <img>/<video>/<audio> 这类「被动混合内容」照样拦，
 * 请求根本发不出去——于是在家时所有图片都只能绕 Cloudflare 隧道。经这里转一手，对页面来说就是同源 https，
 * 不再算混合内容，图片 / 视频真正走局域网。
 *
 * 边界：
 *  · 只转发到 SharedPreferences 里记着的当前局域网地址（bridge-server-lan，前端 storeSet 双写进来的），
 *    不接受页面指定任意目标——否则同源响应等于给页面开了一个读任意站点的口子。
 *  · 只放 /api/ 与 /app/ 两个前缀（媒体接口 + 探测用的公开小图标）。
 *  · HTML 预览的站点挂载（/api/hv/…，v9.63 起前端经这里加载，免得 iframe 里的图片 / 音视频被当混合内容拦掉）：
 *    挂载页经代理后跑在 app 自己的源下，必须把服务端的 CSP sandbox 原样带上——页面因此落在不透明源里，
 *    碰不到 app 的 localStorage / 令牌（iframe 的 sandbox 属性管不到 allow-popups-to-escape-sandbox 弹出去的窗口）。
 *    服务端没给 sandbox 就补一条最严的 sandbox，宁可页面跑不起来也不让它拿到 app 源。
 *    另带 CORS / nosniff / CORP：不透明源里的模块脚本、fetch、crossorigin 贴图都要 Access-Control-Allow-Origin。
 *  · 透传 Range（视频拖进度 / 断点），不透传条件请求头：WebResourceResponse 不接受 3xx 状态码，304 回不去。
 *  · 连不上（出门了 / 电脑睡了）回 502，<img onerror> 里前端会改走隧道（server.js mediaFallbackUrl）。
 *  · shouldInterceptRequest 在 WebView 的后台线程池里调，这里阻塞等连接是允许的；连接超时压短，失败快速回落。
 */
final class LanProxy {
    static final String PREFIX = "/__lan";
    private static final int CONNECT_TIMEOUT_MS = 2500;
    private static final int READ_TIMEOUT_MS = 30_000;
    private static final String[] FWD_REQ = { "Range", "Accept", "User-Agent" };
    private static final String[] FWD_RESP = {
        "Content-Length", "Content-Range", "Accept-Ranges", "Cache-Control", "ETag", "Last-Modified",
        "Content-Disposition", "Expires",
    };
    static final String SITE_PATH = "/api/hv/";
    private static final String[] FWD_RESP_SITE = {
        "Content-Security-Policy", "X-Content-Type-Options", "Cross-Origin-Resource-Policy", "Access-Control-Allow-Origin",
    };

    private final SharedPreferences sp;

    LanProxy(SharedPreferences sp) { this.sp = sp; }

    static boolean matches(Uri uri) {
        String p = uri.getPath();
        return p != null && p.startsWith(PREFIX + "/");
    }

    WebResourceResponse serve(WebResourceRequest req, Uri uri) {
        String lan = sp.getString("bridge-server-lan", "");
        if (lan == null || (lan = lan.trim().replaceAll("/+$", "")).isEmpty()) return fail(502, "no lan");
        Uri lu = Uri.parse(lan);
        if (!"http".equalsIgnoreCase(lu.getScheme()) && !"https".equalsIgnoreCase(lu.getScheme())) return fail(502, "bad lan");

        String path = uri.getEncodedPath();
        if (path == null) return fail(404, "not found");
        path = path.substring(PREFIX.length());
        if (!path.startsWith("/api/") && !path.startsWith("/app/")) return fail(404, "not found");
        String q = uri.getEncodedQuery();
        String target = lan + path + (q != null && !q.isEmpty() ? "?" + q : "");

        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(target).openConnection();
            c.setConnectTimeout(CONNECT_TIMEOUT_MS);
            c.setReadTimeout(READ_TIMEOUT_MS);
            c.setInstanceFollowRedirects(true);
            c.setUseCaches(false);
            String method = req.getMethod();
            c.setRequestMethod("HEAD".equalsIgnoreCase(method) ? "HEAD" : "GET");
            // 不要 gzip：HttpURLConnection 会自动解压，Content-Length 就和正文对不上了
            c.setRequestProperty("Accept-Encoding", "identity");
            Map<String, String> rh = req.getRequestHeaders();
            if (rh != null) {
                for (String k : FWD_REQ) {
                    String v = header(rh, k);
                    if (v != null) c.setRequestProperty(k, v);
                }
            }

            int code = c.getResponseCode();
            if (code >= 300 && code < 400) { c.disconnect(); return fail(502, "redirect"); }
            String reason = c.getResponseMessage();
            if (reason == null || reason.trim().isEmpty()) reason = code < 400 ? "OK" : "Error";

            String ct = c.getContentType();
            String mime = "application/octet-stream", enc = null;
            if (ct != null) {
                String[] parts = ct.split(";");
                mime = parts[0].trim();
                for (int i = 1; i < parts.length; i++) {
                    String p = parts[i].trim();
                    if (p.toLowerCase().startsWith("charset=")) enc = p.substring(8).trim().replace("\"", "");
                }
            }

            Map<String, String> out = new HashMap<>();
            Map<String, List<String>> hf = c.getHeaderFields();
            for (String k : FWD_RESP) {
                String v = first(hf, k);
                if (v != null) out.put(k, v);
            }
            if (path.startsWith(SITE_PATH)) {
                for (String k : FWD_RESP_SITE) {
                    String v = first(hf, k);
                    if (v != null) out.put(k, v);
                }
                String csp = out.get("Content-Security-Policy");
                if (csp == null || !csp.trim().toLowerCase().startsWith("sandbox")) out.put("Content-Security-Policy", "sandbox");
            }

            InputStream body;
            if ("HEAD".equalsIgnoreCase(method)) body = new ByteArrayInputStream(new byte[0]);
            else {
                InputStream raw = code >= 400 ? c.getErrorStream() : c.getInputStream();
                body = raw == null ? new ByteArrayInputStream(new byte[0]) : new Closing(raw, c);
            }
            return new WebResourceResponse(mime, enc, code, reason, out, body);
        } catch (IOException | RuntimeException e) {
            if (c != null) { try { c.disconnect(); } catch (Exception ignored) {} }
            return fail(502, "lan unreachable");
        }
    }

    /**
     * 代理地址在 app 之外打不开：换回真实地址（优先隧道——系统浏览器出了门也能开，没有隧道才用局域网）。
     * 给「预览页里 target=_blank 的链接被 WebView 当成主框架跳转」这种情况用，见 MainActivity.shouldOverrideUrlLoading。
     */
    String outsideUrl(Uri uri) {
        String path = uri.getEncodedPath();
        if (path == null || !path.startsWith(PREFIX + "/")) return null;
        path = path.substring(PREFIX.length());
        String b = sp.getString("bridge-server", "");
        if (b == null || b.trim().isEmpty()) b = sp.getString("bridge-server-lan", "");
        if (b == null || (b = b.trim().replaceAll("/+$", "")).isEmpty()) return null;
        Uri bu = Uri.parse(b);
        if (!"http".equalsIgnoreCase(bu.getScheme()) && !"https".equalsIgnoreCase(bu.getScheme())) return null;
        String q = uri.getEncodedQuery(), f = uri.getEncodedFragment();
        return b + path + (q != null && !q.isEmpty() ? "?" + q : "") + (f != null && !f.isEmpty() ? "#" + f : "");
    }

    private static String header(Map<String, String> h, String name) {
        for (Map.Entry<String, String> e : h.entrySet()) {
            if (e.getKey() != null && e.getKey().equalsIgnoreCase(name)) return e.getValue();
        }
        return null;
    }

    private static String first(Map<String, List<String>> h, String name) {
        if (h == null) return null;
        for (Map.Entry<String, List<String>> e : h.entrySet()) {
            if (e.getKey() != null && e.getKey().equalsIgnoreCase(name) && e.getValue() != null && !e.getValue().isEmpty()) return e.getValue().get(0);
        }
        return null;
    }

    private static WebResourceResponse fail(int code, String msg) {
        Map<String, String> h = new HashMap<>();
        h.put("Cache-Control", "no-store");
        // 错误页也落在 app 源下（挂载页走代理时），一并关进沙箱、禁嗅探
        h.put("Content-Security-Policy", "sandbox");
        h.put("X-Content-Type-Options", "nosniff");
        return new WebResourceResponse("text/plain", "utf-8", code, code == 404 ? "Not Found" : "Bad Gateway", h,
                new ByteArrayInputStream(msg.getBytes()));
    }

    /** 正文读完 / WebView 放弃（换图、翻走）时把连接一起关掉，别让半截响应占着 socket。 */
    private static final class Closing extends FilterInputStream {
        private final HttpURLConnection conn;
        Closing(InputStream in, HttpURLConnection conn) { super(in); this.conn = conn; }
        @Override public void close() throws IOException {
            try { super.close(); } finally { try { conn.disconnect(); } catch (Exception ignored) {} }
        }
    }
}
