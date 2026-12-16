package com.claudebridge.app.nh;

import android.opengl.GLES30;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.nio.ShortBuffer;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * 主页协作通览的玻璃，原生画（原生壁纸垫在 WebView 底下时，网页里的玻璃采不到壁纸，见 web/src/lib/nativeHome.svelte.js）：
 * 通知块、叠在后面露出的卡边、「收起」键、点开变大的详情卡，连同盖在玻璃上的墨层、块的外投影，
 * 以及一叠展开时 / 详情卡背后那层整屏虚化。网页那边只留字和图标，每帧把这些东西此刻在哪、多大、多不透明、谁压着谁打成一包发来
 * （web/src/components/collab/glass/engine.svelte.js 的原生分支）。
 *
 * 玻璃本身照网页的渲染器（visuals/modules/figma-glass/renderer.js 的 render，场景 = components/collab/glass/materials.js 的 buildScene）
 * 逐步移植，着色器是同一份 Figma 原件（GlassShaders）。和网页的不同（都不改看得见的样子）：
 * - 场景里那道 2% 的 Figma 投影不画：它只落在形状外面，而形状外面最后都被裁掉，只让玻璃取到的背景边上暗 1/255 左右；
 * - 毛玻璃按 frost×密度 > 16（Figma 是 32）就先降到一半分辨率再模糊：模糊半径三十来个像素，半分辨率糊出来看不出差别，
 *   像素量少四分之三（详情卡一块就有四五百万像素）；
 * - 画布的平滑圆角裁切（网页是 CSS clip-path）改成上屏时按一张「角」的距离场算覆盖率：Figma 平滑圆角的角在平滑度不变时
 *   只随半径等比缩放，一种平滑度一张 64×64 的距离场就够所有尺寸用；
 * - 墨层（网页是盖在玻璃上的 CSS 渐变）并进上屏那一步：玻璃 × (1 − 墨)；
 * - 外投影（网页是平滑圆角黑块 + filter blur）换成圆角矩形高斯投影的解析近似（Evan Wallace 的做法）：模糊二十来像素，看不出角的差别。
 *
 * 省电：
 * - 每块玻璃画进自己的一张图（只留形状外扩 3 像素那一圈），每帧上屏只是贴图；
 * - 位置 / 尺寸 / 背后的样子变了当场重画（动的过程中透出来的背景照样每帧更新，网页那条规矩）；
 * - 只是壁纸换了一帧：清楚壁纸上的块最快每 66ms 补一次、透的只是虚化壁纸的块最快每 250ms 一次，一帧最多补两块、久没补的先补；
 * - 整屏虚化（四分之一分辨率）停稳时最快每 90ms 重做一次（同网页 blurredWall）；网页那边有东西在动的那一段
 *   （一叠展开 / 收起、详情卡开合，每帧都有新的一包来）壁纸每换一帧就重做——收起时前一半画面还是虚化壁纸为主，
 *   它十来帧一秒，整段动画看着就是卡的（维护者 12-13）；
 * - 有一层不透明的整屏虚化（详情卡开稳了）时，它底下的东西（壁纸、Dock、别的块）一概不画；
 * - 中间纹理按瓦片尺寸留 6 套（块、两层卡边、「收起」键、详情卡各一套就够），详情卡变形时瓦片钉在固定容量里（同网页 padOf）。
 * 所有坐标：网页发来的是 CSS 像素，这里乘 dpr；中间纹理第 0 行 = 顶边（同 GlassGL），壁纸 / 屏幕 / 虚化图是 GL 原点左下。
 */
final class CollabGL {
    private static final String TAG = "CollabGL";
    static final float M = 40f;            // 瓦片四边余量（NOTIFICATION_SCENE.margin）
    static final float E = 3f;             // EDGE_BLEED：高光与内阴影外扩几像素；输出图也只留形状外这一圈
    private static final int CAP_STEP = 16;
    private static final int MAX_SETS = 6;
    private static final long REFRESH_SHARP = 66_000_000L, REFRESH_BLUR = 250_000_000L, BLUR_EVERY = 90_000_000L;
    /** 最近这么久之内网页来过内容不一样的一包 = 有东西在动（动画期间每帧一包；多留这一截，收尾那几帧不掉回省电的节奏） */
    private static final long LIVE_NS = 150_000_000L;
    private static final int BLEND_COLOR_DODGE = 9;
    private static final float SDM = 0.1f; // 角的距离场在角框外多覆盖的比例（抗锯齿那一圈在外面）
    private static final int SDF_N = 64;
    private static final float[] BLACK = {0f, 0f, 0f};

    // ———————————————————————————— 网页发来的场景 ————————————————————————————
    /** 材质（网页 materials.js 发来，这里不抄一份数） */
    static final class Mat {
        float frost = 8, refraction = .8f, depth = 30, dispersion = .15f, splay = 1, light = .61f, angle = 57, bevel = .5f;
        float lift, rim, rimR = 8, smooth = .6f;
        float dropA = .3f, dropY = 20, dropB = 42.27f;
        String key = "";
    }

    /** 一层：玻璃块（drop = false）或整屏虚化（drop = true）。按网页给的先后画（后画的压在上面） */
    static final class Op {
        boolean drop; int plane = 1;            // plane 0 = 垫在 Dock 底下（一叠展开时的薄材质），1 = Dock 上面
        String id = "";
        float x, y, w, h, sx = 1, sy = 1, r, a = 1;   // 此刻的包围盒左上（含变换）、布局尺寸、缩放、圆角、不透明度
        float[] clip;                           // 祖先滚动容器的可见范围 x0 y0 x1 y1（没有 = 不裁）
        float[] ink;                            // 墨层：顶 / 拐点位置 / 拐点 / 底 的不透明度（没有 = 不盖）
        float shadow = -1;                      // 外投影：变大进度 0..1（< 0 = 没有投影）
        float[] layers = new float[0];          // 背后先叠的虚化层：q, a, q, a…
        float[] fills = new float[0];           // 再叠的颜色：c(0 黑 / 1 白), a…
        boolean morph; float capW, capH;        // 尺寸每帧在变（详情卡）：瓦片按 cap 钉住
        float q; float fillC, fillA;            // drop：虚化量、盖在上面的颜色
    }

    static final class Scene {
        Mat mat = new Mat(); boolean light; Op[] ops = new Op[0];
        String raw = "";                        // 网页发来的原文：用来认「和上一包是不是一样」（停稳后网页会把最后一包再发一次）
    }

    static Scene parse(String json) {
        try {
            JSONObject o = new JSONObject(json);
            Scene s = new Scene();
            s.raw = json;
            s.light = o.optInt("L") == 1;
            JSONObject m = o.optJSONObject("m");
            if (m != null) {
                Mat t = s.mat;
                t.frost = f(m, "f", t.frost); t.refraction = f(m, "rf", t.refraction); t.depth = f(m, "dp", t.depth);
                t.dispersion = f(m, "ds", t.dispersion); t.splay = f(m, "sp", t.splay); t.light = f(m, "li", t.light);
                t.angle = f(m, "an", t.angle); t.bevel = f(m, "bv", t.bevel); t.lift = f(m, "lf", 0); t.rim = f(m, "rm", 0);
                t.rimR = f(m, "rr", t.rimR); t.smooth = f(m, "sm", t.smooth);
                t.dropA = f(m, "da", t.dropA); t.dropY = f(m, "dy", t.dropY); t.dropB = f(m, "db", t.dropB);
                t.key = m.toString();
            }
            JSONArray a = o.optJSONArray("o");
            int n = a == null ? 0 : a.length();
            ArrayList<Op> ops = new ArrayList<>(n);
            for (int i = 0; i < n; i++) {
                JSONObject e = a.optJSONObject(i);
                if (e == null) continue;
                Op p = new Op();
                p.a = f(e, "a", 1);
                p.plane = e.optInt("p", 1);
                if (e.optInt("b") == 1) {
                    p.drop = true;
                    p.q = f(e, "q", 14);
                    float[] fl = arr(e, "f");
                    if (fl != null && fl.length >= 2) { p.fillC = fl[0]; p.fillA = fl[1]; }
                } else {
                    p.id = e.optString("i");
                    p.x = f(e, "x", 0); p.y = f(e, "y", 0); p.w = f(e, "w", 0); p.h = f(e, "h", 0);
                    p.sx = f(e, "sx", 1); p.sy = f(e, "sy", 1); p.r = f(e, "r", 0);
                    p.clip = arr(e, "c"); p.ink = arr(e, "k");
                    p.shadow = f(e, "s", -1);
                    float[] u = arr(e, "u"); if (u != null) p.layers = u;
                    float[] fi = arr(e, "f"); if (fi != null) p.fills = fi;
                    float[] mm = arr(e, "m");
                    if (mm != null && mm.length >= 2) { p.morph = true; p.capW = mm[0]; p.capH = mm[1]; }
                    if (!(p.w > 0) || !(p.h > 0)) continue;
                }
                ops.add(p);
            }
            s.ops = ops.toArray(new Op[0]);
            return s;
        } catch (Exception e) { Log.w(TAG, "parse", e); return null; }
    }
    private static float f(JSONObject o, String k, float d) { return (float) o.optDouble(k, d); }
    private static float[] arr(JSONObject o, String k) {
        JSONArray a = o.optJSONArray(k);
        if (a == null) return null;
        float[] r = new float[a.length()];
        for (int i = 0; i < r.length; i++) r[i] = (float) a.optDouble(i, 0);
        return r;
    }

    // ———————————————————————————— 状态 ————————————————————————————
    private static final class ItemState {
        Tex out; int outW, outH;
        float capW, capH;                       // 详情卡瓦片容量（只长不缩）
        float ox, oy, ow, oh;                   // 形状在输出图里的位置与尺寸（像素）
        String geo = "", pos = "", under = "";
        long wallGen = -1, blurGen = -1, at;
        boolean sharp = true;
        boolean ok;
    }

    private Scene scene = new Scene();
    private final HashMap<String, ItemState> states = new HashMap<>();
    private int occ = -1;                       // 最上面那层不透明整屏虚化的下标（-1 = 没有）

    boolean hasOps() { return scene.ops.length > 0; }
    boolean occludesAll() { return occ >= 0; }
    void setScene(Scene s) {
        Scene n = s == null ? new Scene() : s;
        if (!n.raw.equals(scene.raw)) sceneAt = System.nanoTime();
        scene = n;
    }
    private long sceneAt;                       // 最近一次内容有变化的一包是什么时候到的
    private boolean live;
    /** 上一次 prepare 时网页那边有没有东西在动 */
    boolean live() { return live; }

    // ———————————————————————————— GL 对象 ————————————————————————————
    private boolean inited;
    private Prog pSolid, pDown, pBlur, pUp, pCustom, pGlass, pInner, pCompose, pCopy, pPresent, pShadow, pBack, pGauss;
    private int quadVbo, vao, sampLinear, sampNearest, dummyTex;

    void init() {
        if (inited) return;
        pSolid = prog(GlassShaders.SOLID_COLOR_PAINT_LOOP_BLINN_VERTEX, GlassShaders.SOLID_COLOR_PAINT_LOOP_BLINN_FRAGMENT);
        pDown = prog(GlassShaders.DOWNSCALE_TILE_VERTEX, GlassShaders.DOWNSCALE_TILE_FRAGMENT);
        pBlur = prog(GlassShaders.UNCLAMPED_BLUR_TILE_VERTEX, GlassShaders.UNCLAMPED_BLUR_TILE_FRAGMENT);
        pUp = prog(GlassShaders.UPSCALE_TILE_VERTEX, GlassShaders.UPSCALE_TILE_FRAGMENT);
        pCustom = prog(GlassShaders.BLEND_TILE_CUSTOM_VERTEX, GlassShaders.BLEND_TILE_CUSTOM_FRAGMENT);
        pGlass = prog(GlassShaders.GLASS_VERTEX, GlassShaders.GLASS_MASKED_FRAGMENT);
        pInner = prog(GlassShaders.MASK_INNER_SHADOW_TILE_VERTEX, GlassShaders.MASK_INNER_SHADOW_TILE_FRAGMENT);
        pCompose = prog(TILE_VS, COMPOSE_FS);
        pCopy = prog(COPY_VS, COPY_FS);
        pGauss = prog(COPY_VS, GAUSS_FS);
        pBack = prog(COPY_VS, BACK_FS);
        pPresent = prog(PX_VS, PRESENT_FS);
        pShadow = prog(PX_VS, SHADOW_FS);
        units(pCompose, "uTex", 0, "uB0", 1, "uB1", 2);
        units(pPresent, "uTex", 0, "uSdf", 1);

        int[] ids = new int[2];
        GLES30.glGenBuffers(1, ids, 0);
        quadVbo = ids[0];
        GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, quadVbo);
        GLES30.glBufferData(GLES30.GL_ARRAY_BUFFER, 8 * 4, floats(new float[] {0f, 0f, 1f, 0f, 0f, 1f, 1f, 1f}), GLES30.GL_STATIC_DRAW);
        GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, 0);
        GLES30.glGenVertexArrays(1, ids, 0);
        vao = ids[0];
        GLES30.glGenSamplers(2, ids, 0);
        sampLinear = ids[0];
        sampNearest = ids[1];
        samplerParams(sampLinear, GLES30.GL_LINEAR);
        samplerParams(sampNearest, GLES30.GL_NEAREST);
        GLES30.glGenTextures(1, ids, 0);
        dummyTex = ids[0];
        GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, dummyTex);
        GLES30.glTexStorage2D(GLES30.GL_TEXTURE_2D, 1, GLES30.GL_RGBA8, 1, 1);
        GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, 0);
        inited = true;
    }

    void release() {
        if (!inited) return;
        for (Set s : sets.values()) releaseSet(s);
        sets.clear();
        for (ItemState st : states.values()) deleteTex(st.out);
        states.clear();
        releaseBlurs();
        for (int t : sdfs.values()) GLES30.glDeleteTextures(1, new int[] {t}, 0);
        sdfs.clear();
        Prog[] ps = {pSolid, pDown, pBlur, pUp, pCustom, pGlass, pInner, pCompose, pCopy, pPresent, pShadow, pBack, pGauss};
        for (Prog p : ps) if (p != null) GLES30.glDeleteProgram(p.id);
        GLES30.glDeleteBuffers(1, new int[] {quadVbo}, 0);
        GLES30.glDeleteVertexArrays(1, new int[] {vao}, 0);
        GLES30.glDeleteSamplers(2, new int[] {sampLinear, sampNearest}, 0);
        GLES30.glDeleteTextures(1, new int[] {dummyTex}, 0);
        inited = false;
    }

    // ———————————————————————————— 每帧：先把要更新的画好 ————————————————————————————
    private long blurGen;

    /**
     * 上屏之前调（GL 线程，帧缓冲随便绑着，回来时已解绑采样器与 VAO、关掉剪裁与混合）。
     * 按需重做整屏虚化、重画该更新的玻璃。返回下一次还要补画的时刻（System.nanoTime 基准；0 = 没有）
     */
    long prepare(int bgTex, int W, int H, float dpr, long wallGen, long now) {
        Op[] ops = scene.ops;
        live = sceneAt != 0 && now - sceneAt < LIVE_NS;
        if (!inited || ops.length == 0 || W <= 0 || H <= 0) { occ = -1; return 0; }
        // 最上面那层不透明的整屏虚化：它底下的都不画
        occ = -1;
        for (int i = ops.length - 1; i >= 0; i--) if (ops[i].drop && ops[i].plane == 1 && ops[i].a >= 0.999f) { occ = i; break; }
        int from = Math.max(0, occ);
        GLES30.glDisable(GLES30.GL_DEPTH_TEST);
        GLES30.glDisable(GLES30.GL_STENCIL_TEST);
        GLES30.glDisable(GLES30.GL_CULL_FACE);
        GLES30.glDisable(GLES30.GL_DITHER);
        GLES30.glColorMask(true, true, true, true);
        GLES30.glBindVertexArray(vao);
        GLES30.glEnableVertexAttribArray(0);
        curBlend = -1; curProg = null; scissorOn = false;
        GLES30.glDisable(GLES30.GL_SCISSOR_TEST);
        GLES30.glDisable(GLES30.GL_BLEND);

        // 1) 整屏虚化：这一帧要用到的虚化量
        HashSet<Integer> qs = new HashSet<>();
        for (int i = 0; i < ops.length; i++) {
            Op p = ops[i];
            if (!visible(p, i, from)) continue;
            if (p.drop) qs.add(qKey(p.q));
            else for (int k = 0; k + 1 < p.layers.length; k += 2) if (p.layers[k + 1] > 0.001f && qKey(p.layers[k]) > 0) qs.add(qKey(p.layers[k]));
        }
        updateBlurs(bgTex, W, H, dpr, qs, wallGen, now, live);

        // 2) 玻璃：形状 / 位置 / 背后变了当场重画；只是壁纸换了的，按节流补
        final float S = Math.min(4f, dpr);
        final Mat mt = scene.mat;
        final boolean light = scene.light;
        HashSet<String> seen = new HashSet<>();
        ArrayList<Object[]> due = new ArrayList<>();
        long next = 0;
        int forced = 0;
        for (int i = 0; i < ops.length; i++) {
            Op p = ops[i];
            if (p.drop) continue;
            seen.add(p.id);
            if (!visible(p, i, from)) continue;
            ItemState st = states.get(p.id);
            if (st == null) { st = new ItemState(); states.put(p.id, st); }
            String geo = p.w + "|" + p.h + "|" + p.r + "|" + (p.morph ? p.capW + "x" + p.capH : "") + "|" + mt.key + "|" + light + "|" + dpr;
            String pos = p.x + "|" + p.y + "|" + p.sx + "|" + p.sy;
            String under = underKey(p);
            boolean sharp = sharpOf(p);
            if (!st.ok || !geo.equals(st.geo) || !pos.equals(st.pos) || !under.equals(st.under)) {
                renderItem(p, st, bgTex, W, H, dpr, S, mt, light);
                st.geo = geo; st.pos = pos; st.under = under; st.sharp = sharp;
                st.wallGen = wallGen; st.blurGen = blurGen; st.at = now;
                forced++;
                continue;
            }
            boolean stale = sharp ? st.wallGen != wallGen : st.blurGen != blurGen;
            if (!stale) continue;
            long when = st.at + (sharp ? REFRESH_SHARP : REFRESH_BLUR);
            if (when <= now) due.add(new Object[] {p, st});
            else next = next == 0 ? when : Math.min(next, when);
        }
        // 只是壁纸换了的：一帧最多补两块（这一帧已经有块在动就只补一块），久没补的先补
        if (!due.isEmpty()) {
            due.sort((x, y) -> Long.compare(((ItemState) x[1]).at, ((ItemState) y[1]).at));
            int cap = forced > 0 ? 1 : 2;
            for (int k = 0; k < due.size(); k++) {
                Op p = (Op) due.get(k)[0];
                ItemState st = (ItemState) due.get(k)[1];
                if (k < cap) {
                    renderItem(p, st, bgTex, W, H, dpr, S, mt, light);
                    st.wallGen = wallGen; st.blurGen = blurGen; st.at = now;
                } else next = next == 0 ? now + 1 : Math.min(next, now + 1);
            }
        }
        // 不在场景里了的块：放掉它的输出图
        for (Iterator<Map.Entry<String, ItemState>> it = states.entrySet().iterator(); it.hasNext(); ) {
            Map.Entry<String, ItemState> e = it.next();
            if (!seen.contains(e.getKey())) { deleteTex(e.getValue().out); it.remove(); }
        }
        finish();
        return next;
    }

    private boolean visible(Op p, int i, int from) {
        if (p.a <= 0.001f) return false;
        if (occ >= 0 && (i < from || p.plane == 0)) return false;
        return true;
    }
    private static int qKey(float q) { return Math.round(q); }
    private static String underKey(Op p) {
        StringBuilder b = new StringBuilder();
        for (float v : p.layers) b.append(v).append(',');
        b.append('|');
        for (float v : p.fills) b.append(v).append(',');
        return b.toString();
    }
    /** 透出来的有没有清楚的壁纸（虚化层没盖满，或有不虚化的层）：有就跟着壁纸每一帧走，没有只跟着虚化图走 */
    private static boolean sharpOf(Op p) {
        boolean full = false;
        for (int k = 0; k + 1 < p.layers.length; k += 2) {
            if (p.layers[k + 1] > 0.001f && qKey(p.layers[k]) <= 0) return true;
            if (p.layers[k + 1] > 0.999f) full = true;
        }
        return !full;
    }

    // ———————————————————————————— 上屏 ————————————————————————————
    /** Dock 底下那一档（一叠展开时的薄材质）。画进当前绑定的帧缓冲（W×H，视口已设好） */
    void drawUnder(int W, int H, float dpr) { draw(0, W, H, dpr); }
    /** Dock 上面的（块、详情卡与它背后的虚化） */
    void drawOver(int W, int H, float dpr) { draw(1, W, H, dpr); }

    private void draw(int plane, int W, int H, float dpr) {
        Op[] ops = scene.ops;
        if (!inited || ops.length == 0) return;
        if (plane == 0 && occ >= 0) return;
        GLES30.glBindVertexArray(vao);
        GLES30.glEnableVertexAttribArray(0);
        curBlend = -1; curProg = null; scissorOn = false;
        GLES30.glDisable(GLES30.GL_SCISSOR_TEST);
        int from = plane == 1 ? Math.max(0, occ) : 0;
        for (int i = from; i < ops.length; i++) {
            Op p = ops[i];
            if (p.plane != plane || p.a <= 0.001f) continue;
            if (p.drop) drawDrop(p, i == occ, W, H);
            else {
                ItemState st = states.get(p.id);
                if (st == null || !st.ok) continue;
                if (p.shadow >= 0 && scene.mat.dropA > 0) drawShadow(p, W, H, dpr);
                drawItem(p, st, W, H, dpr);
            }
        }
        finish();
    }

    private void drawDrop(Op p, boolean opaque, int W, int H) {
        Tex b = blurs.get(qKey(p.q));
        if (b == null) return;
        scissor(false, 0, 0, 0, 0);
        blend(opaque ? B_COPY : B_PREMUL);
        use(pBack);
        u4f(pBack, "uSrc", 0f, 0f, 1f, 1f);
        float c = p.fillC > 0.5f ? 1f : 0f;
        u4f(pBack, "uFill", c, c, c, p.fillA);
        u1f(pBack, "uAlpha", opaque ? 1f : p.a);
        bindTex(0, b.id, sampLinear);
        drawQuad();
    }

    private void drawShadow(Op p, int W, int H, float dpr) {
        Mat mt = scene.mat;
        float k = 1f + 0.6f * p.shadow, ka = 1f + 0.5f * p.shadow;
        float sigma = mt.dropB / 2f * k * dpr, dy = mt.dropY * k * dpr, alpha = Math.min(1f, mt.dropA * ka) * p.a;
        if (!(sigma > 0.1f) || alpha <= 0.001f) return;
        float X = p.x * dpr, Y = p.y * dpr + dy, Wp = p.w * p.sx * dpr, Hp = p.h * p.sy * dpr;
        float rr = Math.min(p.r * Math.min(p.sx, p.sy) * dpr, Math.min(Wp, Hp) / 2f);
        if (!clipScissor(p, W, H, dpr)) return;
        blend(B_PREMUL);
        use(pShadow);
        u4f(pShadow, "uRect", X, Y, Wp, Hp);
        u2f(pShadow, "uView", W, H);
        u1f(pShadow, "uPad", 3f * sigma + 2f);
        u1f(pShadow, "uSigma", sigma);
        u1f(pShadow, "uCorner", rr);
        u1f(pShadow, "uAlpha", alpha);
        drawQuad();
    }

    private void drawItem(Op p, ItemState st, int W, int H, float dpr) {
        float X = p.x * dpr, Y = p.y * dpr, Wp = p.w * p.sx * dpr, Hp = p.h * p.sy * dpr;
        if (!(Wp > 0) || !(Hp > 0)) return;
        float R = Math.max(0f, Math.min(p.r * Math.min(p.sx, p.sy) * dpr, Math.min(Wp, Hp) / 2f));
        float budget = Math.min(Wp, Hp) / 2f;
        float s = R > 0 ? Math.max(0f, Math.min(scene.mat.smooth, budget / R - 1f)) : 0f;
        float P = R > 0 ? Math.min((1f + s) * R, budget) : 0f;
        if (!clipScissor(p, W, H, dpr)) return;
        blend(B_PREMUL);
        use(pPresent);
        u4f(pPresent, "uRect", X, Y, Wp, Hp);
        u2f(pPresent, "uView", W, H);
        u1f(pPresent, "uPad", 1.5f);
        u1f(pPresent, "uP", P);
        u4f(pPresent, "uOut", st.ox / st.outW, st.oy / st.outH, st.ow / st.outW, st.oh / st.outH);
        float[] k = p.ink;
        if (k != null && k.length >= 4) u4f(pPresent, "uInk", k[0], Math.max(1e-4f, Math.min(1f - 1e-4f, k[1])), k[2], k[3]);
        else u4f(pPresent, "uInk", 0f, 0.5f, 0f, 0f);
        u1f(pPresent, "uAlpha", p.a);
        bindTex(0, st.out.id, sampLinear);
        bindTex(1, P > 0 ? sdfTex(s) : dummyTex, sampLinear);
        drawQuad();
    }

    /** 祖先滚动容器的可见范围（物理像素）设成剪裁框；完全裁没了返回 false */
    private boolean clipScissor(Op p, int W, int H, float dpr) {
        if (p.clip == null || p.clip.length < 4) { scissor(false, 0, 0, 0, 0); return true; }
        int x0 = clampI((int) Math.floor(p.clip[0] * dpr), 0, W), y0 = clampI((int) Math.floor(p.clip[1] * dpr), 0, H);
        int x1 = clampI((int) Math.ceil(p.clip[2] * dpr), 0, W), y1 = clampI((int) Math.ceil(p.clip[3] * dpr), 0, H);
        if (x1 <= x0 || y1 <= y0) return false;
        scissor(true, x0, H - y1, x1 - x0, y1 - y0);
        return true;
    }

    // ———————————————————————————— 一块玻璃（renderer.js render 第 0–5 步） ————————————————————————————
    private static final class Set {
        String key; int PW, PH; float TW, TH, S;
        Tex f1, f2, b, dsA, dsB, cmask, rim;
        int mainVbo, clipVbo, mainN, clipN;
        String shapeKey = "";
        float PL, PT, nw, nh;
    }
    private final LinkedHashMap<String, Set> sets = new LinkedHashMap<>(8, 0.75f, true);

    private void renderItem(Op p, ItemState st, int bgTex, int bgW, int bgH, float dpr, float S, Mat mt, boolean light) {
        final float w = p.w, h = p.h;
        final float r = Math.max(0f, Math.min(p.r, Math.min(w, h) / 2f));
        final float sm = effSmooth(w, h, r, mt.smooth);
        float PL, PT, PR, PB;
        if (p.morph) {
            st.capW = Math.max(st.capW, up(Math.max(w, p.capW)));
            st.capH = Math.max(st.capH, up(Math.max(h, p.capH)));
            float ex = st.capW - w, ey = st.capH - h, el = (float) Math.floor(ex / 2), et = (float) Math.floor(ey / 2);
            PL = M + el; PT = M + et; PR = M + ex - el; PB = M + ey - et;
        } else { PL = PT = PR = PB = M; }
        final float TW = w + PL + PR, TH = h + PT + PB;
        final int PW = Math.max(1, Math.round(TW * S)), PH = Math.max(1, Math.round(TH * S));
        final boolean rim = light && mt.rim > 0;
        Set ss = set(p.morph ? "m|" + PW + "x" + PH + "|" + S : PW + "x" + PH + "|" + S + "|" + w + "|" + h + "|" + r, PW, PH, TW, TH, S);
        String shapeKey = w + "|" + h + "|" + r + "|" + sm + "|" + PL + "|" + PT + "|" + (rim ? mt.rim + "/" + mt.rimR : "-");
        if (!shapeKey.equals(ss.shapeKey)) buildStatic(ss, w, h, r, sm, PL, PT, rim, mt);

        // 玻璃外接矩形（含外扩）在瓦片里的像素范围，四周再留 2 像素
        final int bx0 = clampI((int) Math.floor((PL - E) / TW * PW) - 2, 0, PW);
        final int by0 = clampI((int) Math.floor((PT - E) / TH * PH) - 2, 0, PH);
        final int bx1 = clampI((int) Math.ceil((PL + w + E) / TW * PW) + 2, 0, PW);
        final int by1 = clampI((int) Math.ceil((PT + h + E) / TH * PH) + 2, 0, PH);

        // ---- 第 0 步：瓦片 = 背后的样子（清楚的壁纸 → 各层虚化 → 各层颜色；暗角已在壁纸里）。越出屏幕的部分拉伸边缘像素（同网页外延）
        target(ss.f1, true);
        blend(B_COPY);
        use(pCompose);
        float bx = (p.x - PL * p.sx) * dpr, by = (p.y - PT * p.sy) * dpr, bw = TW * p.sx * dpr, bh = TH * p.sy * dpr;
        u4f(pCompose, "uMap", bw / bgW, -bh / bgH, bx / bgW, 1f - by / bgH);
        bindTex(0, bgTex, sampLinear);
        int nl = 0;
        float[] la = new float[2];
        int[] lt = {dummyTex, dummyTex};
        for (int k = Math.max(0, p.layers.length - 4); k + 1 < p.layers.length && nl < 2; k += 2) {
            if (p.layers[k + 1] <= 0.001f) continue;
            Tex b = qKey(p.layers[k]) > 0 ? blurs.get(qKey(p.layers[k])) : null;
            if (b == null && qKey(p.layers[k]) > 0) continue;
            lt[nl] = b == null ? bgTex : b.id;
            la[nl] = Math.min(1f, p.layers[k + 1]);
            nl++;
        }
        bindTex(1, lt[0], sampLinear);
        bindTex(2, lt[1], sampLinear);
        u2f(pCompose, "uLA", la[0], la[1]);
        float[] fc = new float[4], fa = new float[2];
        int nf = 0;
        for (int k = Math.max(0, p.fills.length - 4); k + 1 < p.fills.length && nf < 2; k += 2) { fc[nf] = p.fills[k] > 0.5f ? 1f : 0f; fa[nf] = p.fills[k + 1]; nf++; }
        u4f(pCompose, "uF0", fc[0], fc[0], fc[0], fa[0]);
        u4f(pCompose, "uF1", fc[1], fc[1], fc[1], fa[1]);
        drawQuad();
        // 第 2 步 fills：浅色材质的 LINEAR_DODGE 提亮
        if (mt.lift > 0) {
            blend(B_DODGE);
            fan(ss, ss.mainVbo, ss.mainN, new float[] {mt.lift, mt.lift, mt.lift}, 1f, 1f);
        }

        // ---- 第 3 步：Glass Effect（必要时降采样 → 三角核模糊 ×2 → glass 按剪裁遮罩写回 F1 → 0.4% 黑色剪裁形状）
        final float ds = chooseDs(mt.frost, S, 16f);
        Tex src = ss.f1;
        if (ds < 1f) {
            if (ss.dsA == null) ss.dsA = newTex(PW, PH);
            if (ss.dsB == null) ss.dsB = newTex(PW, PH);
            float cur = 1f;
            int k = 0;
            while (cur > ds + 1e-6f) {
                float nxt = Math.max(ds, cur / 2f);
                Tex dst = (k++ % 2 == 0) ? ss.dsA : ss.dsB;
                target(dst, true);
                clear();
                blend(B_COPY);
                use(pDown);
                float[] qn = centered(nxt), qc = centered(cur);
                u4f(pDown, "fgU.quad", qn[0], qn[1], qn[2], qn[3]);
                u4f(pDown, "fgU.source", qc[0], qc[1], qc[2], qc[3]);
                bindTex(0, src.id, sampLinear);
                drawQuad();
                src = dst;
                cur = nxt;
            }
        }
        Tex blurred = blurChain(ss, src, Math.max(0.01f, mt.frost), ds, ss.f2, ss.b);
        target(ss.f1, false);
        scissor(true, bx0, by0, bx1 - bx0, by1 - by0);
        blend(B_COPY);
        use(pGlass);
        glassUniforms(ss, w, h, r, sm, PL, PT, ds, mt);
        bindTex(0, blurred.id, sampLinear);
        bindTex(1, dummyTex, sampLinear);
        bindTex(3, ss.cmask.id, sampNearest);
        drawQuad();
        blend(B_PREMUL);
        fan(ss, ss.clipVbo, ss.clipN, BLACK, 0.004f, 1f);
        Tex fin = ss.f1;

        // ---- 第 4 步：浅色材质的边缘提亮（COLOR_DODGE 内阴影）→ blendTileCustom（F1 → F2）
        if (rim && ss.rim != null) {
            target(ss.f2, true);
            scissor(true, bx0, by0, bx1 - bx0, by1 - by0);
            blend(B_COPY);
            use(pCustom);
            u4f(pCustom, "fgU.quad", 0f, 0f, 1f, 1f);
            u1i(pCustom, "fgU.type", BLEND_COLOR_DODGE);
            u1f(pCustom, "fgU.alpha", 1f);
            bindTex(0, ss.rim.id, sampNearest);
            bindTex(1, ss.f1.id, sampNearest);
            drawQuad();
            fin = ss.f2;
        }
        scissor(false, 0, 0, 0, 0);

        // ---- 第 5 步：形状外扩 E 那一块按整像素拷进这块自己的输出图（上屏时再按平滑圆角裁、盖墨层）
        int px0 = clampI((int) Math.floor((PL - E) * S), 0, PW), py0 = clampI((int) Math.floor((PT - E) * S), 0, PH);
        int px1 = clampI((int) Math.ceil((PL + w + E) * S), 0, PW), py1 = clampI((int) Math.ceil((PT + h + E) * S), 0, PH);
        int cw = Math.max(1, px1 - px0), ch = Math.max(1, py1 - py0);
        int needW = cw, needH = ch;
        if (p.morph) { needW = Math.max(cw, (int) Math.ceil((st.capW + 2 * E) * S) + 2); needH = Math.max(ch, (int) Math.ceil((st.capH + 2 * E) * S) + 2); }
        if (st.out == null || st.outW < needW || st.outH < needH || (!p.morph && (st.outW != needW || st.outH != needH))) {
            deleteTex(st.out);
            st.out = newTex(needW, needH);
            st.outW = needW; st.outH = needH;
        }
        GLES30.glBindFramebuffer(GLES30.GL_READ_FRAMEBUFFER, fin.fbo);
        GLES30.glBindFramebuffer(GLES30.GL_DRAW_FRAMEBUFFER, st.out.fbo);
        GLES30.glBlitFramebuffer(px0, py0, px1, py1, 0, 0, cw, ch, GLES30.GL_COLOR_BUFFER_BIT, GLES30.GL_NEAREST);
        GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, 0);
        st.ox = PL * S - px0; st.oy = PT * S - py0; st.ow = w * S; st.oh = h * S;
        st.ok = true;
    }

    private void glassUniforms(Set ss, float w, float h, float r, float sm, float PL, float PT, float ds, Mat mt) {
        final float TW = ss.TW, TH = ss.TH;
        final float cr = Math.min(r, Math.min(w, h) / 2f);
        Prog p = pGlass;
        uMat3(p, "fgU.nodeToTileSpace", new float[] {1f / TW, 0f, 0f, 0f, 1f / TH, 0f, PL / TW, PT / TH, 1f});
        uMat3(p, "fgU.tileToNodeSpace", new float[] {TW, 0f, 0f, 0f, TH, 0f, -PL, -PT, 1f});
        u4f(p, "fgU.quad", 0f, 0f, 1f, 1f);
        u4f(p, "fgU.cornerRadii", cr, cr, cr, cr);
        u4f(p, "fgU.cornerSmoothings", sm, sm, sm, sm);
        u4f(p, "fgU.tintColor", 0f, 0f, 0f, 0f);
        u4f(p, "fgU.directCompositeBackgroundColor", 0f, 0f, 0f, 0f);
        u2f(p, "fgU.nodeSpaceCenterPoint", w / 2f, h / 2f);
        u1f(p, "fgU.maskTextureSize", 1f);
        u1i(p, "fgU.hasUniformCorners", 1);
        u1f(p, "fgU.tileExpansionScale", ds);
        u1f(p, "fgU.splay", mt.splay);
        u1f(p, "fgU.frameRotation", 0f);
        u1f(p, "fgU.refractionIntensity", mt.refraction);
        u1f(p, "fgU.refractionDistance", mt.depth);
        u1f(p, "fgU.lightIntensity", mt.light);
        u1f(p, "fgU.lightAngle", (float) (mt.angle * Math.PI / 180.0));
        u1f(p, "fgU.bevelSize", mt.bevel);
        u1f(p, "fgU.chromaticAberration", mt.dispersion * 0.2f);
        u1i(p, "fgU.directComposite", 0);
        u1i(p, "fgU.textureMaskDirectComposite", 0);
    }

    /** 静态图层（只取决于形状）：剪裁遮罩（外扩 E）、浅色材质的边缘提亮。普通块按尺寸各留一套；详情卡变形时每帧在自己那套里重画 */
    private void buildStatic(Set ss, float w, float h, float r, float sm, float PL, float PT, boolean rim, Mat mt) {
        ss.PL = PL; ss.PT = PT; ss.nw = w; ss.nh = h;
        ss.mainN = uploadPoly(ss.mainVbo, squirclePolygon(0, 0, w, h, r, sm));
        ss.clipN = uploadPoly(ss.clipVbo, squirclePolygon(-E, -E, w + 2 * E, h + 2 * E, r > 0 ? r + E : 0, sm));
        fillPath(ss, ss.cmask, ss.clipVbo, ss.clipN, BLACK, 1f, 1f);
        if (rim) {
            if (ss.rim == null) ss.rim = newTex(ss.PW, ss.PH);
            // (1 − 模糊(形状)) × 剪裁遮罩 × 颜色；临时纹理借 F1 / F2 / B（这一帧的瓦片还没开始画）
            float dsr = chooseDs(mt.rimR, ss.S, 32f);
            fillPath(ss, ss.f1, ss.mainVbo, ss.mainN, BLACK, 1f, dsr);
            Tex b = blurChain(ss, ss.f1, mt.rimR, dsr, ss.f2, ss.b);
            target(ss.f1, true);
            clear();
            blend(B_PREMUL);
            use(pUp);
            float[] c = centered(dsr);
            u4f(pUp, "fgU.quad", 0f, 0f, 1f, 1f);
            u4f(pUp, "fgU.source", c[0], c[1], c[2], c[3]);
            u1i(pUp, "fgU.preserveOpaqueDitherAlpha", 1);
            bindTex(0, b.id, sampLinear);
            drawQuad();
            target(ss.rim, true);
            clear();
            blend(B_PREMUL);
            use(pInner);
            u4f(pInner, "fgU.quad", 0f, 0f, 1f, 1f);
            u4f(pInner, "fgU.color", mt.rim, mt.rim, mt.rim, 1f);
            bindTex(0, ss.f1.id, sampNearest);
            bindTex(1, ss.cmask.id, sampNearest);
            drawQuad();
        }
        ss.shapeKey = w + "|" + h + "|" + r + "|" + sm + "|" + PL + "|" + PT + "|" + (rim ? mt.rim + "/" + mt.rimR : "-");
    }

    private Set set(String key, int PW, int PH, float TW, float TH, float S) {
        Set ss = sets.get(key);
        if (ss != null) { ss.TW = TW; ss.TH = TH; return ss; }
        ss = new Set();
        ss.key = key; ss.PW = PW; ss.PH = PH; ss.TW = TW; ss.TH = TH; ss.S = S;
        ss.f1 = newTex(PW, PH); ss.f2 = newTex(PW, PH); ss.b = newTex(PW, PH); ss.cmask = newTex(PW, PH);
        int[] ids = new int[2];
        GLES30.glGenBuffers(2, ids, 0);
        ss.mainVbo = ids[0]; ss.clipVbo = ids[1];
        sets.put(key, ss);
        Iterator<Map.Entry<String, Set>> it = sets.entrySet().iterator();
        while (sets.size() > MAX_SETS && it.hasNext()) {
            Map.Entry<String, Set> e = it.next();
            if (e.getValue() == ss) continue;
            releaseSet(e.getValue());
            it.remove();
        }
        return ss;
    }

    private void releaseSet(Set s) {
        deleteTex(s.f1); deleteTex(s.f2); deleteTex(s.b); deleteTex(s.dsA); deleteTex(s.dsB); deleteTex(s.cmask); deleteTex(s.rim);
        GLES30.glDeleteBuffers(2, new int[] {s.mainVbo, s.clipVbo}, 0);
    }

    private static float up(float x) { return (float) Math.ceil(x / CAP_STEP) * CAP_STEP; }
    private static float effSmooth(float w, float h, float r, float smoothing) {
        float budget = Math.min(w, h) / 2f, rr = Math.min(r, budget);
        return rr > 0 ? Math.max(0f, Math.min(smoothing, budget / rr - 1f)) : 0f;
    }
    /** 降采样比例：模糊半径 × 密度超过 limit 像素就先缩（Figma 原件 32；毛玻璃这里用 16，见文件头） */
    private static float chooseDs(float blurRadius, float S, float limit) {
        float c = blurRadius * S;
        return c > limit ? limit / c : 1f;
    }
    private static float[] centered(float ds) { return new float[] {0.5f - ds / 2f, 0.5f - ds / 2f, 0.5f + ds / 2f, 0.5f + ds / 2f}; }

    // 三角核分离模糊：count = 模糊半径 × S × ds
    private Tex blurChain(Set ss, Tex src, float radius, float ds, Tex tA, Tex tB) {
        final float count = radius * ss.S * ds;
        target(tA, true);
        blend(B_COPY);
        use(pBlur);
        u4f(pBlur, "fgU.quad", 0f, 0f, 1f, 1f);
        u2f(pBlur, "fgU.blurDelta", 1f / ss.PW, 0f);
        u1f(pBlur, "fgU.count", count);
        bindTex(0, src.id, sampLinear);
        drawQuad();
        target(tB, true);
        u2f(pBlur, "fgU.blurDelta", 0f, 1f / ss.PH);
        bindTex(0, tA.id, sampLinear);
        drawQuad();
        return tB;
    }

    private void fillPath(Set ss, Tex t, int vbo, int n, float[] rgb, float alpha, float ds) {
        target(t, true);
        clear();
        blend(B_PREMUL);
        fan(ss, vbo, n, rgb, alpha, ds);
    }

    // 形状画到当前目标（solidColorPaintLoopBlinn，变换 = clipMatrix(ds)：节点坐标 → 瓦片 NDC）；混合由调用方设
    private void fan(Set ss, int vbo, int n, float[] rgb, float alpha, float ds) {
        final float sx = 2f * ds / ss.TW, sy = 2f * ds / ss.TH;
        final float tx = ds * (2f * ss.PL / ss.TW - 1f), ty = ds * (2f * ss.PT / ss.TH - 1f);
        float[] vt = {sx, 0f, 0f, 0f, sy, 0f, tx, ty, 1f};
        use(pSolid);
        uMat3(pSolid, "fgU.vertexTransform", vt);
        uMat3(pSolid, "fgU.coverTransform", vt);
        u4f(pSolid, "fgU.color", rgb[0], rgb[1], rgb[2], 1f);
        u1f(pSolid, "fgU.alpha", alpha);
        GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, vbo);
        GLES30.glVertexAttribPointer(0, 2, GLES30.GL_FLOAT, false, 8, 0);
        GLES30.glDrawArrays(GLES30.GL_TRIANGLES, 0, n);
    }

    // ———————————————————————————— 整屏虚化（四分之一分辨率；停稳时最快每 90ms 重做，有东西在动时每个壁纸帧；同网页 blurredWall） ————————————————————————————
    private Tex half, quarter, gtmp;
    private final HashMap<Integer, Tex> blurs = new HashMap<>();
    private long blurWall = -1, blurAt;
    private float blurDpr;

    private void updateBlurs(int bgTex, int W, int H, float dpr, HashSet<Integer> qs, long wallGen, long now, boolean live) {
        // 不再用到的虚化量放掉
        for (Iterator<Map.Entry<Integer, Tex>> it = blurs.entrySet().iterator(); it.hasNext(); ) {
            Map.Entry<Integer, Tex> e = it.next();
            if (!qs.contains(e.getKey())) { deleteTex(e.getValue()); it.remove(); }
        }
        if (qs.isEmpty()) return;
        int hw = Math.max(1, (W + 1) / 2), hh = Math.max(1, (H + 1) / 2), qw = Math.max(1, (hw + 1) / 2), qh = Math.max(1, (hh + 1) / 2);
        boolean resized = half == null || half.w != hw || half.h != hh || dpr != blurDpr;
        boolean missing = false;
        for (int q : qs) if (!blurs.containsKey(q)) missing = true;
        if (!resized && !missing && (blurWall == wallGen || (!live && now - blurAt < BLUR_EVERY))) return;
        if (resized) {
            deleteTex(half); deleteTex(quarter); deleteTex(gtmp);
            for (Tex t : blurs.values()) deleteTex(t);
            blurs.clear();
            half = newTex(hw, hh); quarter = newTex(qw, qh); gtmp = newTex(qw, qh);
            blurDpr = dpr;
        }
        scissor(false, 0, 0, 0, 0);
        blend(B_COPY);
        use(pCopy);
        u4f(pCopy, "uSrc", 0f, 0f, 1f, 1f);
        target(half, true);
        bindTex(0, bgTex, sampLinear);
        drawQuad();
        target(quarter, true);
        bindTex(0, half.id, sampLinear);
        drawQuad();
        for (int q : qs) {
            Tex out = blurs.get(q);
            if (out == null) { out = newTex(qw, qh); blurs.put(q, out); }
            float sigma = q * dpr / 4f;
            gauss(quarter, gtmp, sigma, 1f / qw, 0f);
            gauss(gtmp, out, sigma, 0f, 1f / qh);
        }
        blurWall = wallGen; blurAt = now; blurGen++;
    }

    private final float[] ow = new float[64];
    private void gauss(Tex src, Tex dst, float sigma, float dx, float dy) {
        int n = Math.min(64, (int) Math.ceil(3 * sigma));
        double[] wt = new double[n + 2];
        double sum = 0;
        for (int i = 0; i <= n; i++) { wt[i] = Math.exp(-(i * i) / (2.0 * sigma * sigma)); sum += i == 0 ? wt[i] : 2 * wt[i]; }
        int pairs = 0;
        for (int i = 1; i <= n && pairs < 32; i += 2) {
            double a = wt[i] / sum, b = (i + 1 <= n ? wt[i + 1] : 0) / sum, ww = a + b;
            ow[pairs * 2] = (float) ((i * a + (i + 1) * b) / ww);
            ow[pairs * 2 + 1] = (float) ww;
            pairs++;
        }
        target(dst, true);
        use(pGauss);
        u4f(pGauss, "uSrc", 0f, 0f, 1f, 1f);
        u2f(pGauss, "uDir", dx, dy);
        u1f(pGauss, "uW0", (float) (wt[0] / sum));
        u1i(pGauss, "uN", pairs);
        int l = pGauss.loc("uOW");
        if (l >= 0) GLES30.glUniform2fv(l, pairs, ow, 0);
        bindTex(0, src.id, sampLinear);
        drawQuad();
    }

    private void releaseBlurs() {
        deleteTex(half); deleteTex(quarter); deleteTex(gtmp);
        half = quarter = gtmp = null;
        for (Tex t : blurs.values()) deleteTex(t);
        blurs.clear();
        blurWall = -1;
    }

    // ———————————————————————————— 角的距离场 ————————————————————————————
    // Figma 平滑圆角的一个角：平滑度 s 不变时只随半径等比缩放。以「离竖边多远 / 离横边多远」除以角长 p 为坐标（角对角线对称，四个角共用），
    // 存到曲线（两头接着两条直边）的带符号距离（同样除以 p，里面为负）。上屏时 × p 得像素距离，覆盖率 = clamp(0.5 − 距离)
    private final HashMap<Integer, Integer> sdfs = new HashMap<>();

    private int sdfTex(float s) {
        int key = Math.round(s * 50);
        Integer t = sdfs.get(key);
        if (t != null) return t;
        float[] pl = cornerPolyline(key / 50f);
        int N = SDF_N;
        short[] data = new short[N * N];
        for (int j = 0; j < N; j++) {
            float ey = (j + 0.5f) / N * (1 + 2 * SDM) - SDM;
            for (int i = 0; i < N; i++) {
                float ex = (i + 0.5f) / N * (1 + 2 * SDM) - SDM;
                float d = distTo(pl, ex, ey);
                data[j * N + i] = half(inside(pl, ex, ey) ? -d : d);
            }
        }
        int[] ids = new int[1];
        GLES30.glGenTextures(1, ids, 0);
        GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, ids[0]);
        GLES30.glPixelStorei(GLES30.GL_UNPACK_ALIGNMENT, 2);
        ShortBuffer sb = ByteBuffer.allocateDirect(data.length * 2).order(ByteOrder.nativeOrder()).asShortBuffer();
        sb.put(data).position(0);
        GLES30.glTexImage2D(GLES30.GL_TEXTURE_2D, 0, GLES30.GL_R16F, N, N, 0, GLES30.GL_RED, GLES30.GL_HALF_FLOAT, sb);
        GLES30.glPixelStorei(GLES30.GL_UNPACK_ALIGNMENT, 4);
        NhGL.texParams(GLES30.GL_LINEAR);
        GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, 0);
        sdfs.put(key, ids[0]);
        return ids[0];
    }

    /** 右上角那段曲线（renderer.js squirclePolygon 的第一段），换成 (离竖边, 离横边)/p，从 (1,0) 到 (0,1)，两头各接一段直边 */
    static float[] cornerPolyline(float s) {
        final double R = 1, sm = Math.max(0, s), p = (1 + sm) * R;
        final double arcMeasure = 90 * (1 - sm);
        final double arc = Math.sin(rad(arcMeasure / 2)) * R * Math.sqrt(2);
        final double alpha = (90 - arcMeasure) / 2;
        final double p34 = R * Math.tan(rad(alpha / 2));
        final double beta = 45 * sm;
        final double c = p34 * Math.cos(rad(beta));
        final double d = c * Math.tan(rad(beta));
        final double b = (p - arc - c - d) / 3;
        final double a = 2 * b;
        final int segs = 48;
        ArrayList<double[]> pts = new ArrayList<>();
        double[] cur = {0, 0};
        pts.add(new double[] {0, 0});
        cubic(pts, cur, segs, a, 0, a + b, 0, a + b + c, d);
        // 圆弧：圆心 (p − R, R)，从当前点顺时针转到当前点 + (arc, arc)
        double ox = p - R, oy = R, ex = cur[0] + arc, ey = cur[1] + arc;
        double a0 = Math.atan2(cur[1] - oy, cur[0] - ox), a1 = Math.atan2(ey - oy, ex - ox);
        while (a1 < a0) a1 += Math.PI * 2;
        double rr = Math.hypot(cur[0] - ox, cur[1] - oy);
        for (int i = 1; i <= segs; i++) { double t = a0 + (a1 - a0) * i / segs; pts.add(new double[] {ox + rr * Math.cos(t), oy + rr * Math.sin(t)}); }
        cur[0] = ex; cur[1] = ey;
        cubic(pts, cur, segs, d, c, d, b + c, d, a + b + c);
        float[] out = new float[(pts.size() + 2) * 2];
        int o = 0;
        out[o++] = 6f; out[o++] = 0f;                                     // 顶边往外接一段
        for (double[] q : pts) { out[o++] = (float) ((p - q[0]) / p); out[o++] = (float) (q[1] / p); }
        out[o++] = 0f; out[o++] = 6f;                                     // 右边往下接一段
        return out;
    }
    private static void cubic(ArrayList<double[]> pts, double[] cur, int segs, double x1, double y1, double x2, double y2, double x3, double y3) {
        final double sx = cur[0], sy = cur[1];
        for (int i = 1; i <= segs; i++) {
            double t = (double) i / segs, u = 1 - t;
            double bx = u * u * u * sx + 3 * u * u * t * (sx + x1) + 3 * u * t * t * (sx + x2) + t * t * t * (sx + x3);
            double by = u * u * u * sy + 3 * u * u * t * (sy + y1) + 3 * u * t * t * (sy + y2) + t * t * t * (sy + y3);
            pts.add(new double[] {bx, by});
        }
        cur[0] = sx + x3; cur[1] = sy + y3;
    }
    private static double rad(double deg) { return deg * Math.PI / 180.0; }

    private static float distTo(float[] pl, float x, float y) {
        float best = Float.MAX_VALUE;
        for (int i = 0; i + 3 < pl.length; i += 2) {
            float ax = pl[i], ay = pl[i + 1], bx = pl[i + 2], by = pl[i + 3];
            float vx = bx - ax, vy = by - ay, wx = x - ax, wy = y - ay;
            float l2 = vx * vx + vy * vy;
            float t = l2 > 0 ? Math.max(0f, Math.min(1f, (wx * vx + wy * vy) / l2)) : 0f;
            float dx = wx - t * vx, dy = wy - t * vy;
            best = Math.min(best, dx * dx + dy * dy);
        }
        return (float) Math.sqrt(best);
    }
    /** 里面 = 离竖边 > 0 且离横边 > 曲线在这个「离竖边」处的值（曲线是单调的：离竖边从大到小，离横边从小到大） */
    private static boolean inside(float[] pl, float x, float y) {
        if (x <= 0) return false;
        if (x >= 1) return y > 0;
        for (int i = 0; i + 3 < pl.length; i += 2) {
            float ax = pl[i], ay = pl[i + 1], bx = pl[i + 2], by = pl[i + 3];
            if ((x <= ax && x >= bx) || (x >= ax && x <= bx)) {
                float g = ax == bx ? Math.max(ay, by) : ay + (by - ay) * (x - ax) / (bx - ax);
                return y > g;
            }
        }
        return false;
    }

    /** float → 半精度（距离场的数都在 ±2 以内） */
    static short half(float f) {
        int x = Float.floatToIntBits(f);
        int sign = (x >>> 16) & 0x8000;
        int v = (x & 0x7fffffff) + 0x1000;
        if (v >= 0x47800000) return (short) (sign | 0x7bff);
        if (v >= 0x38800000) return (short) (sign | ((v - 0x38000000) >>> 13));
        if (v < 0x33000000) return (short) sign;
        int e = (x & 0x7fffffff) >>> 23;
        return (short) (sign | ((((x & 0x7fffff) | 0x800000) + (0x800000 >>> (e - 102))) >>> (126 - e)));
    }

    // ———————————————————————————— 平滑圆角多边形（renderer.js squirclePolygon；同 GlassGL） ————————————————————————————
    private static float[] squirclePolygon(double x, double y, double w, double h, double r0, double smoothing) {
        final int segs = 24;
        ArrayList<double[]> pts = new ArrayList<>();
        final double budget = Math.min(w, h) / 2;
        if (r0 <= 0) {
            return new float[] {(float) x, (float) y, (float) (x + w), (float) y, (float) (x + w), (float) (y + h), (float) x, (float) (y + h)};
        }
        final double R = Math.min(r0, budget);
        final double s = Math.max(0, Math.min(smoothing, budget / R - 1));
        final double p = Math.min((1 + s) * R, budget);
        final double arcMeasure = 90 * (1 - s);
        final double arc = Math.sin(rad(arcMeasure / 2)) * R * Math.sqrt(2);
        final double alpha = (90 - arcMeasure) / 2;
        final double p34 = R * Math.tan(rad(alpha / 2));
        final double beta = 45 * s;
        final double c = p34 * Math.cos(rad(beta));
        final double d = c * Math.tan(rad(beta));
        final double b = (p - arc - c - d) / 3;
        final double a = 2 * b;
        final double[] cur = new double[2];
        move(pts, cur, w - p, 0);
        cubic(pts, cur, segs, a, 0, a + b, 0, a + b + c, d);
        arcTo(pts, cur, segs, w - R, R, arc, arc);
        cubic(pts, cur, segs, d, c, d, b + c, d, a + b + c);
        move(pts, cur, w, h - p);
        cubic(pts, cur, segs, 0, a, 0, a + b, -d, a + b + c);
        arcTo(pts, cur, segs, w - R, h - R, -arc, arc);
        cubic(pts, cur, segs, -c, d, -(b + c), d, -(a + b + c), d);
        move(pts, cur, p, h);
        cubic(pts, cur, segs, -a, 0, -(a + b), 0, -(a + b + c), -d);
        arcTo(pts, cur, segs, R, h - R, -arc, -arc);
        cubic(pts, cur, segs, -d, -c, -d, -(b + c), -d, -(a + b + c));
        move(pts, cur, 0, p);
        cubic(pts, cur, segs, 0, -a, 0, -(a + b), d, -(a + b + c));
        arcTo(pts, cur, segs, R, R, arc, -arc);
        cubic(pts, cur, segs, c, -d, b + c, -d, a + b + c, -d);
        float[] out = new float[pts.size() * 2];
        for (int i = 0; i < pts.size(); i++) { out[i * 2] = (float) (x + pts.get(i)[0]); out[i * 2 + 1] = (float) (y + pts.get(i)[1]); }
        return out;
    }
    private static void move(ArrayList<double[]> pts, double[] cur, double px, double py) { cur[0] = px; cur[1] = py; pts.add(new double[] {px, py}); }
    private static void arcTo(ArrayList<double[]> pts, double[] cur, int segs, double ox, double oy, double dx, double dy) {
        final double ex = cur[0] + dx, ey = cur[1] + dy;
        double a0 = Math.atan2(cur[1] - oy, cur[0] - ox), a1 = Math.atan2(ey - oy, ex - ox);
        while (a1 < a0) a1 += Math.PI * 2;
        final double rr = Math.hypot(cur[0] - ox, cur[1] - oy);
        for (int i = 1; i <= segs; i++) { double t = a0 + (a1 - a0) * i / segs; pts.add(new double[] {ox + rr * Math.cos(t), oy + rr * Math.sin(t)}); }
        cur[0] = ex; cur[1] = ey;
    }
    /** 扇形三角化（三角形 (p0, pi, pi+1)；形状是凸的）写进 vbo，返回顶点数 */
    private int uploadPoly(int vbo, float[] pts) {
        int n = pts.length / 2;
        float[] v = new float[Math.max(0, n - 2) * 6];
        int o = 0;
        for (int i = 1; i < n - 1; i++) {
            v[o++] = pts[0]; v[o++] = pts[1];
            v[o++] = pts[i * 2]; v[o++] = pts[i * 2 + 1];
            v[o++] = pts[i * 2 + 2]; v[o++] = pts[i * 2 + 3];
        }
        GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, vbo);
        GLES30.glBufferData(GLES30.GL_ARRAY_BUFFER, Math.max(4, v.length * 4), floats(v.length == 0 ? new float[1] : v), GLES30.GL_DYNAMIC_DRAW);
        return v.length / 2;
    }

    // ———————————————————————————— GL 小工具（同 GlassGL） ————————————————————————————
    private static final class Tex {
        final int id, fbo, w, h;
        Tex(int id, int fbo, int w, int h) { this.id = id; this.fbo = fbo; this.w = w; this.h = h; }
    }
    private static final int B_COPY = 0, B_PREMUL = 1, B_DODGE = 2;
    private int curBlend = -1;
    private Prog curProg;
    private boolean scissorOn;

    private void blend(int mode) {
        if (mode == curBlend) return;
        curBlend = mode;
        if (mode == B_COPY) { GLES30.glDisable(GLES30.GL_BLEND); return; }
        GLES30.glEnable(GLES30.GL_BLEND);
        GLES30.glBlendEquationSeparate(GLES30.GL_FUNC_ADD, GLES30.GL_FUNC_ADD);
        if (mode == B_PREMUL) GLES30.glBlendFuncSeparate(GLES30.GL_ONE, GLES30.GL_ONE_MINUS_SRC_ALPHA, GLES30.GL_ONE, GLES30.GL_ONE_MINUS_SRC_ALPHA);
        else GLES30.glBlendFuncSeparate(GLES30.GL_ONE, GLES30.GL_ONE, GLES30.GL_ONE, GLES30.GL_ONE_MINUS_SRC_ALPHA);
    }
    private void use(Prog p) { if (p == curProg) return; curProg = p; GLES30.glUseProgram(p.id); }
    private static final int[] ATTACH0 = {GLES30.GL_COLOR_ATTACHMENT0};
    private void target(Tex t, boolean invalidate) {
        GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, t.fbo);
        GLES30.glViewport(0, 0, t.w, t.h);
        scissor(false, 0, 0, 0, 0);
        if (invalidate) GLES30.glInvalidateFramebuffer(GLES30.GL_FRAMEBUFFER, 1, ATTACH0, 0);
    }
    private void scissor(boolean on, int x, int y, int w, int h) {
        if (on) { if (!scissorOn) GLES30.glEnable(GLES30.GL_SCISSOR_TEST); GLES30.glScissor(x, y, w, h); }
        else if (scissorOn) GLES30.glDisable(GLES30.GL_SCISSOR_TEST);
        scissorOn = on;
    }
    private void clear() { GLES30.glClearColor(0f, 0f, 0f, 0f); GLES30.glClear(GLES30.GL_COLOR_BUFFER_BIT); }
    private void bindTex(int unit, int tex, int sampler) {
        GLES30.glActiveTexture(GLES30.GL_TEXTURE0 + unit);
        GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, tex);
        GLES30.glBindSampler(unit, sampler);
    }
    private void drawQuad() {
        GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, quadVbo);
        GLES30.glVertexAttribPointer(0, 2, GLES30.GL_FLOAT, false, 8, 0);
        GLES30.glDrawArrays(GLES30.GL_TRIANGLE_STRIP, 0, 4);
    }
    /** 每次对外调用结束：把外壳要的状态摆回来（采样器、VAO、剪裁、混合、程序） */
    private void finish() {
        scissor(false, 0, 0, 0, 0);
        GLES30.glDisable(GLES30.GL_BLEND);
        curBlend = -1;
        for (int u = 0; u < 4; u++) { GLES30.glActiveTexture(GLES30.GL_TEXTURE0 + u); GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, 0); GLES30.glBindSampler(u, 0); }
        GLES30.glActiveTexture(GLES30.GL_TEXTURE0);
        GLES30.glBindVertexArray(0);
        GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, 0);
        GLES30.glUseProgram(0);
        curProg = null;
    }
    private Tex newTex(int w, int h) {
        int[] ids = new int[1];
        GLES30.glGenTextures(1, ids, 0);
        int t = ids[0];
        GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, t);
        GLES30.glTexStorage2D(GLES30.GL_TEXTURE_2D, 1, GLES30.GL_RGBA8, w, h);
        NhGL.texParams(GLES30.GL_NEAREST);
        GLES30.glGenFramebuffers(1, ids, 0);
        int f = ids[0];
        GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, f);
        GLES30.glFramebufferTexture2D(GLES30.GL_FRAMEBUFFER, GLES30.GL_COLOR_ATTACHMENT0, GLES30.GL_TEXTURE_2D, t, 0);
        // 新纹理内容未定义：清一遍（详情卡的输出图只用左上一块、虚化图第一次可能只画一部分）
        GLES30.glViewport(0, 0, w, h);
        GLES30.glDisable(GLES30.GL_SCISSOR_TEST);
        scissorOn = false;
        clear();
        return new Tex(t, f, w, h);
    }
    private void deleteTex(Tex t) {
        if (t == null) return;
        GLES30.glDeleteFramebuffers(1, new int[] {t.fbo}, 0);
        GLES30.glDeleteTextures(1, new int[] {t.id}, 0);
    }
    private static void samplerParams(int s, int filter) {
        GLES30.glSamplerParameteri(s, GLES30.GL_TEXTURE_MIN_FILTER, filter);
        GLES30.glSamplerParameteri(s, GLES30.GL_TEXTURE_MAG_FILTER, filter);
        GLES30.glSamplerParameteri(s, GLES30.GL_TEXTURE_WRAP_S, GLES30.GL_CLAMP_TO_EDGE);
        GLES30.glSamplerParameteri(s, GLES30.GL_TEXTURE_WRAP_T, GLES30.GL_CLAMP_TO_EDGE);
    }
    private static FloatBuffer floats(float[] v) {
        FloatBuffer fb = ByteBuffer.allocateDirect(v.length * 4).order(ByteOrder.nativeOrder()).asFloatBuffer();
        fb.put(v).position(0);
        return fb;
    }
    private static int clampI(int v, int lo, int hi) { return v < lo ? lo : (v > hi ? hi : v); }

    private static final class Prog {
        final int id;
        private final HashMap<String, Integer> locs = new HashMap<>();
        Prog(int id) { this.id = id; }
        int loc(String n) { Integer l = locs.get(n); if (l == null) { l = GLES30.glGetUniformLocation(id, n); locs.put(n, l); } return l; }
    }
    private static int compile(int type, String src) {
        int s = GLES30.glCreateShader(type);
        GLES30.glShaderSource(s, src);
        GLES30.glCompileShader(s);
        int[] ok = new int[1];
        GLES30.glGetShaderiv(s, GLES30.GL_COMPILE_STATUS, ok, 0);
        if (ok[0] == 0) { String log = GLES30.glGetShaderInfoLog(s); GLES30.glDeleteShader(s); throw new IllegalStateException("CollabGL 着色器编译失败：" + log); }
        return s;
    }
    private static Prog prog(String vs, String fs) {
        int v = compile(GLES30.GL_VERTEX_SHADER, vs), f = compile(GLES30.GL_FRAGMENT_SHADER, fs);
        int p = GLES30.glCreateProgram();
        GLES30.glAttachShader(p, v);
        GLES30.glAttachShader(p, f);
        GLES30.glBindAttribLocation(p, 0, "_p2vs_location0");
        GLES30.glLinkProgram(p);
        GLES30.glDeleteShader(v);
        GLES30.glDeleteShader(f);
        int[] ok = new int[1];
        GLES30.glGetProgramiv(p, GLES30.GL_LINK_STATUS, ok, 0);
        if (ok[0] == 0) { String log = GLES30.glGetProgramInfoLog(p); GLES30.glDeleteProgram(p); throw new IllegalStateException("CollabGL 程序链接失败：" + log); }
        Prog pr = new Prog(p);
        GLES30.glUseProgram(p);
        String[] samplers = {"fgTex0", "fgTex1", "fgTex2", "fgMask", "uTex"};
        int[] us = {0, 1, 2, 3, 0};
        for (int i = 0; i < samplers.length; i++) { int l = pr.loc(samplers[i]); if (l >= 0) GLES30.glUniform1i(l, us[i]); }
        GLES30.glUseProgram(0);
        return pr;
    }
    private static void units(Prog p, Object... kv) {
        GLES30.glUseProgram(p.id);
        for (int i = 0; i + 1 < kv.length; i += 2) { int l = p.loc((String) kv[i]); if (l >= 0) GLES30.glUniform1i(l, (Integer) kv[i + 1]); }
        GLES30.glUseProgram(0);
    }
    private static void u1f(Prog p, String n, float v) { int l = p.loc(n); if (l >= 0) GLES30.glUniform1f(l, v); }
    private static void u1i(Prog p, String n, int v) { int l = p.loc(n); if (l >= 0) GLES30.glUniform1i(l, v); }
    private static void u2f(Prog p, String n, float a, float b) { int l = p.loc(n); if (l >= 0) GLES30.glUniform2f(l, a, b); }
    private static void u4f(Prog p, String n, float a, float b, float c, float d) { int l = p.loc(n); if (l >= 0) GLES30.glUniform4f(l, a, b, c, d); }
    private static void uMat3(Prog p, String n, float[] cols) { int l = p.loc(n); if (l >= 0) GLES30.glUniformMatrix3fv(l, 1, false, cols, 0); }

    // ———————————————————————————— 本文件自己的着色器 ————————————————————————————
    // 瓦片 / 离屏图的整块四边形：帧缓冲第 0 行 ↔ 采样 v = 0（不翻转，各纹理按自己的行序原样对应）
    private static final String TILE_VS = """
            #version 300 es
            precision highp float;
            layout(location = 0) in vec2 _p2vs_location0;
            out vec2 vUv;
            void main() { vUv = _p2vs_location0; gl_Position = vec4(_p2vs_location0 * 2.0 - 1.0, 0.0, 1.0); }
            """;
    private static final String COPY_VS = """
            #version 300 es
            precision highp float;
            layout(location = 0) in vec2 _p2vs_location0;
            uniform vec4 uSrc;
            out vec2 vUv;
            void main() { vUv = uSrc.xy + _p2vs_location0 * uSrc.zw; gl_Position = vec4(_p2vs_location0 * 2.0 - 1.0, 0.0, 1.0); }
            """;
    private static final String COPY_FS = """
            #version 300 es
            precision highp float;
            uniform highp sampler2D uTex;
            in vec2 vUv;
            layout(location = 0) out vec4 o;
            void main() { o = texture(uTex, vUv); }
            """;
    // 瓦片背后：清楚的壁纸（瓦片 v=0 = 顶边 → 壁纸纹理坐标，GL 原点左下）→ 两层虚化各按透明度叠 → 两层颜色各按透明度叠
    private static final String COMPOSE_FS = """
            #version 300 es
            precision highp float;
            uniform highp sampler2D uTex;
            uniform highp sampler2D uB0;
            uniform highp sampler2D uB1;
            uniform vec4 uMap;
            uniform vec2 uLA;
            uniform vec4 uF0;
            uniform vec4 uF1;
            in vec2 vUv;
            layout(location = 0) out vec4 o;
            void main() {
              vec2 st = vUv * uMap.xy + uMap.zw;
              vec3 c = texture(uTex, st).rgb;
              if (uLA.x > 0.0) c = mix(c, texture(uB0, st).rgb, uLA.x);
              if (uLA.y > 0.0) c = mix(c, texture(uB1, st).rgb, uLA.y);
              c = mix(c, uF0.rgb, uF0.a);
              c = mix(c, uF1.rgb, uF1.a);
              o = vec4(c, 1.0);
            }
            """;
    // 分离高斯（线性采样两两并成一次取样）
    private static final String GAUSS_FS = """
            #version 300 es
            precision highp float;
            uniform highp sampler2D uTex;
            uniform vec2 uDir;
            uniform float uW0;
            uniform vec2 uOW[32];
            uniform int uN;
            in vec2 vUv;
            layout(location = 0) out vec4 o;
            void main() {
              vec4 c = texture(uTex, vUv) * uW0;
              for (int i = 0; i < 32; i++) {
                if (i >= uN) break;
                vec2 d = uDir * uOW[i].x;
                c += (texture(uTex, vUv + d) + texture(uTex, vUv - d)) * uOW[i].y;
              }
              o = c;
            }
            """;
    // 整屏虚化：虚化壁纸上盖一层颜色，整体乘透明度（预乘）
    private static final String BACK_FS = """
            #version 300 es
            precision highp float;
            uniform highp sampler2D uTex;
            uniform vec4 uFill;
            uniform float uAlpha;
            in vec2 vUv;
            layout(location = 0) out vec4 o;
            void main() {
              vec3 c = mix(texture(uTex, vUv).rgb, uFill.rgb, uFill.a);
              o = vec4(c, 1.0) * uAlpha;
            }
            """;
    // 屏幕上的矩形（物理像素，原点左上）四周外扩 uPad
    private static final String PX_VS = """
            #version 300 es
            precision highp float;
            layout(location = 0) in vec2 _p2vs_location0;
            uniform vec4 uRect;
            uniform vec2 uView;
            uniform float uPad;
            out vec2 vPx;
            void main() {
              vec2 p = uRect.xy - uPad + _p2vs_location0 * (uRect.zw + 2.0 * uPad);
              vPx = p;
              gl_Position = vec4(p.x / uView.x * 2.0 - 1.0, 1.0 - p.y / uView.y * 2.0, 0.0, 1.0);
            }
            """;
    // 上屏：平滑圆角覆盖率（角的距离场 × 角长；直边处按离边距离）、墨层、整体透明度
    private static final String PRESENT_FS = """
            #version 300 es
            precision highp float;
            uniform highp sampler2D uTex;
            uniform highp sampler2D uSdf;
            uniform vec4 uRect;
            uniform float uP;
            uniform vec4 uOut;
            uniform vec4 uInk;
            uniform float uAlpha;
            in vec2 vPx;
            layout(location = 0) out vec4 o;
            const float SDM = 0.1;
            void main() {
              vec2 lp = vPx - uRect.xy;
              float ex = min(lp.x, uRect.z - lp.x), ey = min(lp.y, uRect.w - lp.y);
              float sd;
              if (uP > 0.0 && ex < uP && ey < uP) sd = texture(uSdf, (vec2(ex, ey) / uP + SDM) / (1.0 + 2.0 * SDM)).r * uP;
              else sd = -min(ex, ey);
              float cov = clamp(0.5 - sd, 0.0, 1.0);
              if (cov <= 0.0) discard;
              vec2 ln = lp / uRect.zw;
              vec4 c = texture(uTex, uOut.xy + ln * uOut.zw);
              float y = clamp(ln.y, 0.0, 1.0);
              float k = y < uInk.y ? mix(uInk.x, uInk.z, y / uInk.y) : mix(uInk.z, uInk.w, (y - uInk.y) / (1.0 - uInk.y));
              c.rgb *= 1.0 - clamp(k, 0.0, 1.0);
              o = c * (cov * uAlpha);
            }
            """;
    // 外投影：圆角矩形高斯模糊的解析近似（Evan Wallace, "Fast Rounded Rectangle Shadows"）
    private static final String SHADOW_FS = """
            #version 300 es
            precision highp float;
            uniform vec4 uRect;
            uniform float uSigma;
            uniform float uCorner;
            uniform float uAlpha;
            in vec2 vPx;
            layout(location = 0) out vec4 o;
            float gaussian(float x, float s) { return exp(-(x * x) / (2.0 * s * s)) / (2.5066282746 * s); }
            vec2 erf2(vec2 x) { vec2 s = sign(x), a = abs(x); x = 1.0 + (0.278393 + (0.230389 + 0.078108 * (a * a)) * a) * a; x *= x; return s - s / (x * x); }
            float boxX(float x, float y, float sigma, float corner, vec2 hs) {
              float delta = min(hs.y - corner - abs(y), 0.0);
              float curved = hs.x - corner + sqrt(max(0.0, corner * corner - delta * delta));
              vec2 integral = 0.5 + 0.5 * erf2((x + vec2(-curved, curved)) * (0.7071067812 / sigma));
              return integral.y - integral.x;
            }
            void main() {
              vec2 hs = uRect.zw * 0.5;
              vec2 p = vPx - (uRect.xy + hs);
              float low = p.y - hs.y, high = p.y + hs.y;
              float start = clamp(-3.0 * uSigma, low, high), end = clamp(3.0 * uSigma, low, high);
              float step = (end - start) / 4.0;
              float y = start + step * 0.5, v = 0.0;
              for (int i = 0; i < 4; i++) { v += boxX(p.x, p.y - y, uSigma, uCorner, hs) * gaussian(y, uSigma) * step; y += step; }
              o = vec4(0.0, 0.0, 0.0, 1.0) * clamp(v * uAlpha, 0.0, 1.0);
            }
            """;
}
