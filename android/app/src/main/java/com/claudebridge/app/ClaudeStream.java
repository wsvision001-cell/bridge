package com.claudebridge.app;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * 纯原生 Claude 对话传输（替掉隐形 WebView）。POST /api/chat 的 SSE 流，纯 Java 解析事件，
 * 把回复/思考/错误回调给 FloatingShellService → 原生胶囊状态渲染。无任何 WebView/前端依赖。
 *
 * 鉴权/地址同 PhoneControlService：从 SharedPreferences("bridge") 取 bridge-server + bridge-token（Bearer）。
 * 会话续连：记住 server 下发的 sessionId，下一轮带上 → 多轮上下文。
 * 取消：disconnect() 打断流式读取（worker.interrupt 对阻塞 socket 读不可靠）。
 */
public class ClaudeStream {

    public interface Listener {
        void onText(String segText);      // 当前这一段回复正文（流式累积；每次工具调用后清零→操控时只显示新说的那句）→ 输出态
        void onThinking();                // Claude 在想、还没出正文 → 思考态
        void onToolUse();                 // Claude 调工具（操作手机）→ 行动态
        void onDone(String fullText);     // 本轮结束（最终正文）
        void onError(String msg);
    }

    // 连丢三个心跳（服务端 15s 一发）判死链。宁可报错让用户重试，也不要 worker
    // 永久阻塞、胶囊永远显示「思考中」。
    private static final int READ_TIMEOUT_MS = 45_000;

    private final SharedPreferences sp;
    private volatile Thread worker;
    private volatile boolean cancelled;
    private volatile HttpURLConnection conn;
    private String sessionId;             // 续连
    private String model, effort;         // 挂载会话配置（new/continue 时 FloatingShellService 注入；model/effort 每轮随 body 带）

    private final String deviceId;   // 这台手机的身份：PC 据此知道胶囊里这轮对话是从哪台手机发起的
    private final Context ctx;       // 报错文案按界面语言（L.t）现取
    public ClaudeStream(Context ctx) { this.ctx = ctx; sp = ctx.getSharedPreferences("bridge", Context.MODE_PRIVATE); deviceId = DeviceIdentity.id(ctx); }

    /** 挂载会话配置：continue 带入 sessionId（续连被拖那条对话）、new 传 null（首条指令后由 SDK 回填）。 */
    public void setMountConfig(String sessionId, String model, String effort) {
        this.sessionId = sessionId; this.model = model; this.effort = effort;
    }
    /** 卸载：清掉续连，下次挂载从头开始。 */
    public void clearSession() { this.sessionId = null; }

    public void send(final String message, final Listener cb) {
        cancel();
        cancelled = false;
        worker = new Thread(() -> run(message, cb));
        worker.start();
    }

    public void cancel() {
        cancelled = true;
        HttpURLConnection c = conn;
        if (c != null) { try { c.disconnect(); } catch (Exception ignored) {} }
        if (worker != null) { try { worker.interrupt(); } catch (Exception ignored) {} }
    }

    /** 打断后端当前 gen：cancel() 只断本地 SSE 读取，但后端为支持 reattach【断开不 abort】，
        必须显式 POST /api/stop 才真停。双击打断时配合 cancel() 一起调。 */
    public void stopRemote() {
        String base0 = sp.getString("bridge-server", "");
        final String tok = sp.getString("bridge-token", null);
        if (base0 == null || base0.isEmpty()) return;
        final String base = base0.replaceAll("/+$", "");
        new Thread(() -> {
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(base + "/api/stop").openConnection();
                c.setRequestMethod("POST");
                if (tok != null && !tok.isEmpty()) c.setRequestProperty("Authorization", "Bearer " + tok);
                c.setRequestProperty("Content-Type", "application/json");
                c.setConnectTimeout(8000); c.setReadTimeout(8000); c.setDoOutput(true);
                OutputStream os = c.getOutputStream(); os.write("{}".getBytes("UTF-8")); os.close();
                c.getResponseCode(); c.disconnect();
            } catch (Exception ignored) {}
        }).start();
    }

    private void run(String message, Listener cb) {
        String base = sp.getString("bridge-server", "");
        String token = sp.getString("bridge-token", null);
        if (base == null || base.isEmpty()) { if (!cancelled) cb.onError(L.t(ctx, "未连接电脑，请先在应用中设置电脑地址。", "Not connected to your computer. Set the computer address in the app first.")); return; }
        base = base.replaceAll("/+$", "");
        StringBuilder full = new StringBuilder();
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(base + "/api/chat").openConnection();
            conn = c;
            c.setRequestMethod("POST");
            if (token != null && !token.isEmpty()) c.setRequestProperty("Authorization", "Bearer " + token);
            c.setRequestProperty("Content-Type", "application/json");
            c.setRequestProperty("Accept", "text/event-stream");
            c.setRequestProperty("X-Bridge-Device", deviceId);
            c.setConnectTimeout(15000);
            // 流式但【不能】不设读超时：隧道/移动网络静默断开时 socket 半开，
            // readLine() 会永久阻塞——worker 泄漏、胶囊永远卡在思考态、HUD 一直让位。
            // 服务端每 15s 发一个 ": ping" 心跳（startMultiHeartbeat 覆盖每个订阅者，
            // 长工具运行期间也发），所以连丢三个心跳就足以判死，不会误杀慢思考。
            c.setReadTimeout(READ_TIMEOUT_MS);
            c.setDoOutput(true);
            JSONObject body = new JSONObject();
            body.put("message", message);
            body.put("agent", "claude");
            body.put("source", "capsule");   // 胶囊轮标记：服务端记到 gen、/api/active 透出，网页端据此不镜像挂载（防挂载预热把 claude 分页拽进对话）
            if (sessionId != null) body.put("sessionId", sessionId);
            if (model != null && !model.isEmpty()) body.put("model", model);
            if (effort != null && !effort.isEmpty()) body.put("effort", effort);
            OutputStream os = c.getOutputStream();
            os.write(body.toString().getBytes("UTF-8"));
            os.close();

            int code = c.getResponseCode();
            if (code == 401) { if (!cancelled) cb.onError(L.t(ctx, "未登录或身份验证失败", "Not signed in, or sign-in failed")); return; }
            if (code != 200) { if (!cancelled) cb.onError(L.t(ctx, "服务器错误：HTTP ", "Server error: HTTP ") + code); return; }

            BufferedReader r = new BufferedReader(new InputStreamReader(c.getInputStream(), "UTF-8"));
            StringBuilder data = new StringBuilder();
            String line;
            while (!cancelled && (line = r.readLine()) != null) {
                if (line.isEmpty()) {                       // 空行=一帧结束
                    if (data.length() > 0) {
                        int st = handleEvent(data.toString(), full, cb);
                        data.setLength(0);
                        if (st != 0) return;                // 1=done / 2=error，已回调
                    }
                    continue;
                }
                if (line.charAt(0) == ':') continue;        // ": ping" 心跳
                if (line.startsWith("data:")) {
                    String d = line.substring(5);
                    if (d.startsWith(" ")) d = d.substring(1);
                    data.append(d);
                }
            }
            if (!cancelled) cb.onDone(full.toString());      // 流关了也没显式 done → 收尾
        } catch (java.net.SocketTimeoutException e) {
            // 45s 没收到任何字节（连心跳都没有）= 链路已死。这一轮在电脑上很可能还在跑：
            // 让用户知道是连接断了而不是任务没了，重开 app / 拉胶囊会经 /api/active 重新挂上。
            if (!cancelled) cb.onError(L.t(ctx, "连接已断开：45 秒内未收到数据。任务可能仍在电脑上运行，请在应用中查看。",
                    "Connection lost: no data for 45 sec. The task may still be running on your computer. Check in the app."));
        } catch (Exception e) {
            if (!cancelled) cb.onError(msgOf(e));
        } finally {
            if (c != null) { try { c.disconnect(); } catch (Exception ignored) {} }
            if (conn == c) conn = null;
        }
    }

    // 0=继续 1=done(已 onDone) 2=error(已 onError)
    private int handleEvent(String json, StringBuilder full, Listener cb) {
        try {
            JSONObject ev = new JSONObject(json);
            switch (ev.optString("type", "")) {
                case "session": {
                    String sid = ev.optString("sessionId", null);
                    if (sid != null && !sid.isEmpty()) sessionId = sid;
                    return 0;
                }
                case "text":
                    full.append(ev.optString("text", ""));
                    if (!cancelled) cb.onText(full.toString());
                    return 0;
                case "thinking":
                    if (full.length() == 0 && !cancelled) cb.onThinking();
                    return 0;
                case "tool":
                    if (!cancelled) cb.onToolUse();   // Claude 调工具=操作 → 行动态
                    full.setLength(0);   // 一段说话(text)后必跟一个动作(tool)：动作后清空累积，下一段 text 只显示「新说的那句」、
                                         // 不再连带之前的——否则操控持续行动时输出态把历次说的全堆成一坨。纯对话(无 tool)不清空、照常流式累积全文。
                    return 0;
                case "done": {
                    String res = ev.optString("result", "");
                    if (full.length() == 0 && !res.isEmpty()) full.append(res);
                    if (!cancelled) cb.onDone(full.toString());
                    return 1;
                }
                case "error":
                    if (!cancelled) cb.onError(ev.optString("message", ev.optString("title", L.t(ctx, "发生错误", "Something went wrong"))));
                    return 2;
                default:
                    return 0;   // tool/usage/context/gen_media… 胶囊不渲染，忽略
            }
        } catch (Exception ignored) { return 0; }
    }

    private static String msgOf(Exception e) {
        String m = e.getMessage();
        return (m == null || m.isEmpty()) ? e.getClass().getSimpleName() : m;
    }
}
