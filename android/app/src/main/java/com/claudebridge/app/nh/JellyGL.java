package com.claudebridge.app.nh;

import android.opengl.GLES30;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 主页的玻璃，原生画（原生壁纸垫在 WebView 底下时，网页里的玻璃采不到壁纸，见 web/src/lib/nativeHome.svelte.js）：
 * 底部 Dock、右上账户胶囊、协作通览的块 / 卡边 /「收起」/ 详情卡，连同一叠展开时与详情卡背后那层整屏虚化。
 * 网页那边只留字和图标，每帧把每块玻璃此刻的数据（在哪、多大、果冻形变、背后叠什么、材质、不透明度、先后）打成一包发来
 * （web/src/components/collab/glass/engine.svelte.js 的原生分支）；形变的弹簧在网页推，这里只管画。
 * 着色器和网页是同一份算法（JellyShaders 由网页的 wgsl.js 转写），材质的数也是网页发来的，这里不另抄一份。
 *
 * 画法：壁纸 → 一张模糊金字塔（每级减半，所有块共用）→ 各层从底到顶画进一张整屏图层 → 图层贴到壁纸上。
 * 省电：
 * - 只是壁纸换了一帧：金字塔与图层最快每 REFRESH 重做一次，中间几帧只贴图层；网页那边有东西在动的那一段每个壁纸帧都重做；
 * - 有一层不透明的整屏虚化（详情卡开稳了）时，它底下的东西（壁纸、别的块）一概不画；
 * - 图层只清、只贴用到的那一块。
 * 坐标：网页发来的是 CSS 像素、左上原点；金字塔第 0 行是顶边；屏幕、壁纸、图层是 GL 的左下原点。
 */
final class JellyGL {
    private static final String TAG = "JellyGL";
    private static final int LEVELS = 6;
    private static final long REFRESH = 40_000_000L;
    /** 最近这么久之内网页来过内容不一样的一包 = 有东西在动（动画期间每帧一包；多留这一截，收尾那几帧不掉回省电的节奏） */
    private static final long LIVE_NS = 150_000_000L;
    private static final int U = 26;       // 一块玻璃每帧的数：box bow misc 各 4、pull 前 2、touch under fills 各 4

    // ———————————————————————————— 网页发来的场景 ————————————————————————————
    /** 一层：玻璃（drop = false）或整屏虚化（drop = true）。数组里靠后的压在上面 */
    static final class Op {
        boolean drop; float a = 1;
        float[] g, s, u, mat, clip;        // g：画布左上角 x y、缩放 kx ky；s：画布宽高；clip：祖先滚动容器的可见范围（没有 = 不裁）
        float lod, fillC, fillA;           // drop：模糊到第几级、盖在上面的灰度与不透明度
    }
    static final class Scene {
        Op[] ops = new Op[0];
        int pw, ph;                        // 金字塔第 0 级多大（网页按同一个数把模糊量换成级数）
        String raw = "";                   // 原文：认「和上一包是不是一样」（停稳后网页会把最后一包再发一次）
    }

    static Scene parse(String json) {
        try {
            JSONObject o = new JSONObject(json);
            Scene s = new Scene();
            s.raw = json;
            float[] p = arr(o, "p");
            if (p != null && p.length >= 2) { s.pw = clamp((int) p[0], 16, 4096); s.ph = clamp((int) p[1], 16, 4096); }
            JSONArray ma = o.optJSONArray("m"), a = o.optJSONArray("o");
            float[][] mats = new float[ma == null ? 0 : ma.length()][];
            for (int i = 0; i < mats.length; i++) mats[i] = floats(ma.optJSONArray(i));
            int n = a == null ? 0 : a.length(), k = 0;
            Op[] ops = new Op[n];
            for (int i = 0; i < n; i++) {
                JSONObject e = a.optJSONObject(i);
                if (e == null) continue;
                Op q = new Op();
                q.a = (float) e.optDouble("a", 1);
                if (e.optInt("b") == 1) {
                    q.drop = true;
                    q.lod = (float) e.optDouble("l", 3);
                    float[] f = arr(e, "f");
                    if (f != null && f.length >= 2) { q.fillC = f[0]; q.fillA = f[1]; }
                } else {
                    q.g = arr(e, "g"); q.s = arr(e, "s"); q.u = arr(e, "u"); q.clip = arr(e, "c");
                    int m = e.optInt("m", -1);
                    q.mat = m >= 0 && m < mats.length ? mats[m] : null;
                    if (len(q.g) < 4 || len(q.s) < 2 || len(q.u) < U || len(q.mat) < JellyShaders.MATERIAL * 4) continue;
                }
                ops[k++] = q;
            }
            s.ops = k == n ? ops : java.util.Arrays.copyOf(ops, k);
            return s;
        } catch (Exception e) { Log.w(TAG, "parse", e); return null; }
    }
    private static int len(float[] a) { return a == null ? 0 : a.length; }
    private static float[] arr(JSONObject o, String k) { return floats(o.optJSONArray(k)); }
    private static float[] floats(JSONArray a) {
        if (a == null) return null;
        float[] r = new float[a.length()];
        for (int i = 0; i < r.length; i++) r[i] = (float) a.optDouble(i, 0);
        return r;
    }
    private static int clamp(int v, int lo, int hi) { return Math.max(lo, Math.min(hi, v)); }

    // ———————————————————————————— 状态 ————————————————————————————
    private Scene scene = new Scene();
    private long sceneAt;
    private boolean live, dirty = true;
    private int occ = -1;                   // 最上面那层不透明整屏虚化的下标（-1 = 没有）
    private long pyrWall = -1, pyrAt;
    private int pyrTex, pyrW, pyrH;
    private final int[] pyrFbo = new int[LEVELS];
    private final NhGL.Fbo layer = new NhGL.Fbo();
    private final int[] used = new int[4];  // 图层里画过东西的那一块（GL 左下原点的 x0 y0 x1 y1）
    private boolean layerOk;
    private float lastDpr;

    void setScene(Scene s) {
        Scene n = s == null ? new Scene() : s;
        if (n.raw.equals(scene.raw)) return;
        scene = n; sceneAt = System.nanoTime(); dirty = true;
    }
    boolean hasOps() { return scene.ops.length > 0; }
    /** 有一层不透明的整屏虚化盖着：底下的壁纸不用画 */
    boolean occludesAll() { return occ >= 0 && layerOk; }
    /** 上一次 prepare 时网页那边有没有东西在动 */
    boolean live() { return live; }

    // ———————————————————————————— GL 对象 ————————————————————————————
    private final NhGL gl;
    private int pDown, pDrop, pCard, pSprite;
    private final java.util.HashMap<String, Integer> locs = new java.util.HashMap<>();

    /** 着色器编不过就抛出来：外壳据此请网页把壁纸和玻璃都接回去自己画 */
    JellyGL(NhGL gl) {
        this.gl = gl;
        pDown = link(JellyShaders.DOWN_FS, "jelly-down");
        pDrop = link(JellyShaders.DROP_FS, "jelly-drop");
        pCard = link(JellyShaders.CARD_FS, "jelly-card");
        pSprite = link(NhGL.FS_SPRITE, "jelly-layer");
    }
    private static int link(String fs, String label) {
        int p = NhGL.compile(NhGL.VS_RECT, fs, label);
        int[] ok = new int[1];
        GLES30.glGetProgramiv(p, GLES30.GL_LINK_STATUS, ok, 0);
        if (ok[0] == 0) throw new IllegalStateException(label + " 编译失败");
        return p;
    }
    private int loc(int p, String n) {
        String k = p + n;
        Integer l = locs.get(k);
        if (l == null) { l = GLES30.glGetUniformLocation(p, n); locs.put(k, l); }
        return l;
    }

    void release() {
        for (int p : new int[]{ pDown, pDrop, pCard, pSprite }) if (p != 0) GLES30.glDeleteProgram(p);
        pDown = pDrop = pCard = pSprite = 0;
        releasePyramid();
        layer.release();
        layerOk = false;
    }
    private void releasePyramid() {
        if (pyrTex != 0) { GLES30.glDeleteFramebuffers(LEVELS, pyrFbo, 0); GLES30.glDeleteTextures(1, new int[]{ pyrTex }, 0); }
        pyrTex = 0; pyrWall = -1;
    }

    // ———————————————————————————— 每帧 ————————————————————————————
    /**
     * 上屏之前调（GL 线程）：按需重做金字塔与图层。bgTex：壁纸 + 主页暗角，屏幕同尺寸。
     * 返回下一次还要补画的时刻（System.nanoTime 基准；0 = 没有）。回来时帧缓冲绑定不定，剪裁与混合都关着
     */
    long prepare(int bgTex, int W, int H, float dpr, long wallGen, long now) {
        live = sceneAt != 0 && now - sceneAt < LIVE_NS;
        Op[] ops = scene.ops;
        occ = -1;
        if (ops.length == 0 || scene.pw == 0) { layerOk = false; return 0; }
        for (int i = ops.length - 1; i >= 0; i--) if (ops[i].drop && ops[i].a >= 0.999f) { occ = i; break; }
        if (dpr != lastDpr || layer.w != W || layer.h != H) { lastDpr = dpr; dirty = true; }
        long next = 0;
        boolean sized = ensurePyramid(scene.pw, scene.ph);
        if (sized || pyrWall != wallGen) {
            if (sized || pyrWall < 0 || live || now - pyrAt >= REFRESH) { buildPyramid(bgTex); prove(bgTex); pyrWall = wallGen; pyrAt = now; dirty = true; }
            else next = pyrAt + REFRESH;
        }
        if (dirty || !layerOk) { paintLayer(W, H, dpr); dirty = false; }
        return next;
    }

    /** 把图层贴到当前绑定的帧缓冲（W×H，视口已设好）上 */
    void draw(int W, int H) {
        if (!layerOk || used[2] <= used[0] || used[3] <= used[1]) return;
        if (occ >= 0) GLES30.glDisable(GLES30.GL_BLEND); else premul();
        GLES30.glUseProgram(pSprite);
        GLES30.glActiveTexture(GLES30.GL_TEXTURE0);
        GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, layer.tex);
        GLES30.glUniform1i(loc(pSprite, "u_tex"), 0);
        rect(pSprite, used[0], H - used[3], used[2] - used[0], used[3] - used[1], W, H);
        GLES30.glUniform4f(loc(pSprite, "u_uv"), used[0] / (float) W, used[3] / (float) H, used[2] / (float) W, used[1] / (float) H);
        GLES30.glUniform1f(loc(pSprite, "u_alpha"), 1f);
        gl.drawQuad();
        GLES30.glDisable(GLES30.GL_BLEND);
    }

    // 每通道 10 位：大面积的淡渐变 8 位会出色阶。画不进去的机器退到 8 位；还不行就抛出来，请网页接回去自己画
    private int format = GLES30.GL_RGB10_A2;
    private boolean proven;
    private boolean ensurePyramid(int w, int h) {
        if (pyrTex != 0 && pyrW == w && pyrH == h) return false;
        if (!makePyramid(w, h, format)) downgrade(w, h);
        return true;
    }
    private void downgrade(int w, int h) {
        if (format == GLES30.GL_RGBA8 || !makePyramid(w, h, format = GLES30.GL_RGBA8)) throw new IllegalStateException("模糊金字塔建不起来");
    }
    /** 头一回画完验一眼：有的驱动不报错、但什么也没画进去（旧版 SwiftShader 实测），玻璃会是一块黑。着色器写的不透明度恒为 1，读到 0 就是没画上 */
    private void prove(int bgTex) {
        if (proven) return;
        if (!drawn()) { downgrade(pyrW, pyrH); buildPyramid(bgTex); if (!drawn()) throw new IllegalStateException("模糊金字塔画不进去"); }
        proven = true;
    }
    private boolean drawn() {
        java.nio.ByteBuffer b = java.nio.ByteBuffer.allocateDirect(4);
        GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, pyrFbo[3]);
        GLES30.glReadPixels(Math.max(1, pyrW >> 3) / 2, Math.max(1, pyrH >> 3) / 2, 1, 1, GLES30.GL_RGBA, GLES30.GL_UNSIGNED_BYTE, b);
        boolean ok = (b.get(3) & 255) > 0;
        if (!ok) Log.w(TAG, "金字塔没画进去：格式 " + Integer.toHexString(format));
        return ok;
    }
    private boolean makePyramid(int w, int h, int format) {
        releasePyramid();
        pyrW = w; pyrH = h;
        // 先把别处留下的错误读空：错误标记会一直留到有人来读，不清的话壁纸哪一帧的错会算到这里头上（次数封顶：上下文丢了会一直报）
        for (int i = 0; i < 8 && GLES30.glGetError() != GLES30.GL_NO_ERROR; i++) { }
        int[] a = new int[1];
        GLES30.glGenTextures(1, a, 0); pyrTex = a[0];
        GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, pyrTex);
        GLES30.glTexStorage2D(GLES30.GL_TEXTURE_2D, LEVELS, format, w, h);
        NhGL.texParams(GLES30.GL_LINEAR);
        GLES30.glGenFramebuffers(LEVELS, pyrFbo, 0);
        boolean ok = true;
        for (int i = 0; i < LEVELS; i++) {
            GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, pyrFbo[i]);
            GLES30.glFramebufferTexture2D(GLES30.GL_FRAMEBUFFER, GLES30.GL_COLOR_ATTACHMENT0, GLES30.GL_TEXTURE_2D, pyrTex, i);
            int st = GLES30.glCheckFramebufferStatus(GLES30.GL_FRAMEBUFFER);
            ok &= st == GLES30.GL_FRAMEBUFFER_COMPLETE;
            if (st != GLES30.GL_FRAMEBUFFER_COMPLETE) Log.w(TAG, "金字塔第 " + i + " 级画不进去：格式 " + Integer.toHexString(format) + " 状态 " + Integer.toHexString(st));
        }
        int err = GLES30.glGetError();
        if (err != GLES30.GL_NO_ERROR) { Log.w(TAG, "金字塔 GL 错误 " + Integer.toHexString(err)); ok = false; }
        return ok;
    }
    private static void levels(int min, int max, int filter) {
        GLES30.glTexParameteri(GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_BASE_LEVEL, min);
        GLES30.glTexParameteri(GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_MAX_LEVEL, max);
        GLES30.glTexParameteri(GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_MIN_FILTER, filter);
    }
    private static final int[] ATT = { GLES30.GL_COLOR_ATTACHMENT0 };
    private void buildPyramid(int bgTex) {
        GLES30.glDisable(GLES30.GL_BLEND);
        GLES30.glUseProgram(pDown);
        GLES30.glActiveTexture(GLES30.GL_TEXTURE0);
        GLES30.glUniform1i(loc(pDown, "bg"), 0);
        float[] u = new float[12];
        for (int i = 0; i < LEVELS; i++) {
            int w = Math.max(1, pyrW >> i), h = Math.max(1, pyrH >> i);
            GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, pyrFbo[i]);
            GLES30.glInvalidateFramebuffer(GLES30.GL_FRAMEBUFFER, 1, ATT, 0);
            GLES30.glViewport(0, 0, w, h);
            GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, i == 0 ? bgTex : pyrTex);
            // 读上一级、写这一级：可读的范围限在上一级，不和正在写的那级打架
            if (i > 0) levels(i - 1, i - 1, GLES30.GL_LINEAR);
            // 壁纸是左下原点，金字塔第 0 行是顶边：第 0 级上下翻一次。暗角已经在壁纸里了
            u[0] = 1; u[1] = i == 0 ? -1 : 1; u[2] = 0; u[3] = i == 0 ? 1 : 0;
            u[8] = w; u[9] = h;
            GLES30.glUniform4fv(loc(pDown, "u"), 3, u, 0);
            rect(pDown, 0, 0, w, h, w, h);
            gl.drawQuad();
        }
        GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, pyrTex);
        levels(0, LEVELS - 1, GLES30.GL_LINEAR_MIPMAP_LINEAR);
    }

    private final float[] card = new float[JellyShaders.FIELDS * 4];
    private void paintLayer(int W, int H, float dpr) {
        if (layer.w != W || layer.h != H || layer.fb == 0) { layer.ensure(W, H); used[0] = used[1] = 0; used[2] = W; used[3] = H; }
        GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, layer.fb);
        GLES30.glViewport(0, 0, W, H);
        GLES30.glEnable(GLES30.GL_SCISSOR_TEST);
        // 先清掉上一次画过的那一块
        GLES30.glScissor(used[0], used[1], Math.max(0, used[2] - used[0]), Math.max(0, used[3] - used[1]));
        GLES30.glClearColor(0, 0, 0, 0);
        GLES30.glClear(GLES30.GL_COLOR_BUFFER_BIT);
        int ux0 = W, uy0 = H, ux1 = 0, uy1 = 0;
        GLES30.glActiveTexture(GLES30.GL_TEXTURE0);
        GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, pyrTex);
        premul();
        Op[] ops = scene.ops;
        final float vw = W / dpr, vh = H / dpr;
        for (int i = Math.max(0, occ); i < ops.length; i++) {
            Op p = ops[i];
            if (p.a <= 0.001f) continue;
            float x = 0, y = 0, w = W, h = H;
            if (!p.drop) { x = p.g[0] * dpr; y = p.g[1] * dpr; w = p.s[0] * p.g[2] * dpr; h = p.s[1] * p.g[3] * dpr; }
            // 剪裁框 = 这一层的矩形 ∩ 祖先滚动容器的可见范围（GL 左下原点）
            float x0 = x, y0 = y, x1 = x + w, y1 = y + h;
            if (len(p.clip) >= 4) { x0 = Math.max(x0, p.clip[0] * dpr); y0 = Math.max(y0, p.clip[1] * dpr); x1 = Math.min(x1, p.clip[2] * dpr); y1 = Math.min(y1, p.clip[3] * dpr); }
            int sx0 = clamp((int) Math.floor(x0), 0, W), sx1 = clamp((int) Math.ceil(x1), 0, W);
            int sy0 = clamp(H - (int) Math.ceil(y1), 0, H), sy1 = clamp(H - (int) Math.floor(y0), 0, H);
            if (sx1 <= sx0 || sy1 <= sy0) continue;
            GLES30.glScissor(sx0, sy0, sx1 - sx0, sy1 - sy0);
            ux0 = Math.min(ux0, sx0); uy0 = Math.min(uy0, sy0); ux1 = Math.max(ux1, sx1); uy1 = Math.max(uy1, sy1);
            if (p.drop) {
                GLES30.glUseProgram(pDrop);
                GLES30.glUniform1i(loc(pDrop, "bg"), 0);
                GLES30.glUniform4fv(loc(pDrop, "u"), 2, new float[]{ W, H, p.lod, p.a >= 0.999f ? 1 : p.a, p.fillC, p.fillA, 0, 0 }, 0);
                rect(pDrop, 0, 0, W, H, W, H);
            } else {
                set(JellyShaders.VIEW, dpr, p.a, vw, vh);
                System.arraycopy(p.g, 0, card, JellyShaders.HOST * 4, 4);
                System.arraycopy(p.u, 0, card, JellyShaders.BOX * 4, 12);
                set(JellyShaders.PULL, p.u[12], p.u[13], 0, 0);
                safe(p);
                System.arraycopy(p.u, 14, card, JellyShaders.TOUCH * 4, 12);
                System.arraycopy(p.mat, 0, card, JellyShaders.ITEM * 4, JellyShaders.MATERIAL * 4);
                GLES30.glUseProgram(pCard);
                GLES30.glUniform1i(loc(pCard, "bg"), 0);
                GLES30.glUniform4fv(loc(pCard, "u"), JellyShaders.FIELDS, card, 0);
                GLES30.glUniform3f(loc(pCard, "uOrg"), x, y, H);
                rect(pCard, x, y, w, h, W, H);
            }
            gl.drawQuad();
        }
        GLES30.glDisable(GLES30.GL_SCISSOR_TEST);
        GLES30.glDisable(GLES30.GL_BLEND);
        used[0] = ux0; used[1] = uy0; used[2] = ux1; used[3] = uy1;
        layerOk = true;
    }
    /** 画布里露得出来的那一块（画布自己的 CSS 像素）：投影在它的边上收到 0，剪裁框切下去的地方才没有直边。同网页 glass/clip.js 的 safeRect */
    private void safe(Op p) {
        float w = p.s[0], h = p.s[1];
        if (len(p.clip) < 4) { set(JellyShaders.SAFE, 0, 0, w, h); return; }
        set(JellyShaders.SAFE, Math.max(0, (p.clip[0] - p.g[0]) / p.g[2]), Math.max(0, (p.clip[1] - p.g[1]) / p.g[3]),
            Math.min(w, (p.clip[2] - p.g[0]) / p.g[2]), Math.min(h, (p.clip[3] - p.g[1]) / p.g[3]));
    }
    private void set(int i, float a, float b, float c, float d) { card[i * 4] = a; card[i * 4 + 1] = b; card[i * 4 + 2] = c; card[i * 4 + 3] = d; }
    private void rect(int p, float x, float y, float w, float h, float vw, float vh) {
        GLES30.glUniform4f(loc(p, "u_rect"), x, y, w, h);
        GLES30.glUniform2f(loc(p, "u_view"), vw, vh);
    }
    private static void premul() {
        GLES30.glEnable(GLES30.GL_BLEND);
        GLES30.glBlendEquation(GLES30.GL_FUNC_ADD);
        GLES30.glBlendFunc(GLES30.GL_ONE, GLES30.GL_ONE_MINUS_SRC_ALPHA);
    }
}
