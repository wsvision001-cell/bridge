package com.claudebridge.app.nh;

import android.opengl.GLES30;
import android.util.Log;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * 主页 Figma 玻璃（底部 Dock、右上账户胶囊）的 OpenGL ES 3.0 移植。
 *
 * 对照的网页路径：components/FigmaGlass.svelte → visuals/modules/figma-glass/renderer.js 的 FigmaGlassRenderer.render，
 * 场景 = NOTIFICATION_SCENE 去掉三道 LINEAR_BURN 描边、smoothing 0、EDGE_BLEED 3、cacheFills 开、
 * strength 乘到折射与色散上、strength < 1 时按半超采样（S = dpr，而不是 dpr ≤ 2 时的 2×dpr）。
 * 着色器是 Figma 原件（figma-shaders.js 的 WGSL）经 naga 机械翻成的 GLSL，见 {@link GlassShaders}；
 * 本文件只做胶水，渲染步骤逐条对照 renderer.js（注释里的「第 N 步」就是 render() 里的编号）。
 *
 * 坐标约定：所有中间纹理（瓦片）第 0 行 = 瓦片顶边（与 WebGPU 一致，见 GlassShaders 说明第 3 条），
 * 只有两头要换算：第 0 步从外壳的背景纹理（GL 原点左下）拷进瓦片、最后一步把瓦片画回屏幕。
 *
 * 和网页逐像素等价、但做法不同的地方（都不改输出）：
 * - loop-Blinn「模板非零环绕 + 覆盖」两步填充改成直接画同一组扇形三角形：形状是凸的圆角矩形，
 *   扇形三角形不重叠，按 GL 光栅化规则每个像素中心恰好落在一个三角形里，覆盖集合与模板法相同，不需要模板缓冲；
 * - maskBackgroundBlurTile 并进 glass（GLASS_MASKED_FRAGMENT）：遮罩外丢弃，遮罩内直接写 glass 结果；
 * - LINEAR_DODGE 填充直接把形状画成 LINEAR_DODGE 混合（原版先画进「形状×颜色」纹理再 blendTileSimple 叠上去，
 *   该纹理形状外为 0、叠上去不改变目标）；
 * - 两道 LINEAR_DODGE 内阴影预先按同一混合叠成一张静态纹理，每帧叠一次（颜色通道逐值相同，alpha 最多差 1/255，
 *   而形状内 alpha 本来就是 1）；
 * - 投影的 maskKnockoutShadowTile（阴影 × 形状外）只和尺寸有关，静态图层里用原件着色器算好存下，每帧直接叠（逐值相同）；
 * - 横向模糊的中间纹理借用 F1（此后 F1 只会被整块重写），每帧纹理 3 张（F1、F2、B）；
 * - 只影响形状外的步骤用剪裁框限在玻璃外接矩形里（形状外的像素最后会被裁掉，原版也算了但看不见）。
 *
 * GlassShaders.java 由脚本生成（npm naga-wasm 31.1.0 的 translate wgsl→glsl "300 es"，再做该文件头列出的几处改名），别手改。
 */
public final class GlassGL {
  private static final String TAG = "GlassGL";

  // ---------- 场景参数（renderer.js NOTIFICATION_SCENE，FigmaGlass.svelte 去掉 LINEAR_BURN 投影） ----------
  private static final float M = 40f;                 // 瓦片四边余量（CSS px），= FigmaGlass 的 M
  private static final float EDGE_BLEED = 3f;         // FigmaGlass 的 EDGE_BLEED
  private static final float SHADOW_RADIUS = 15f, SHADOW_X = 0f, SHADOW_Y = 8f, SHADOW_SPREAD = 0f, SHADOW_ALPHA = 0.02f;
  private static final float FILL_DODGE_GRAY = 0.06275f;   // LINEAR_DODGE 填充，opacity 1
  private static final float FILL_LUM_GRAY = 1f, FILL_LUM_OPACITY = 0.04f;   // LUMINOSITY 填充
  private static final float FROST = 6f, REFRACTION = 0.7f, DEPTH = 30f, DISPERSION = 0.2f;
  private static final float LIGHT_ANGLE_DEG = 0f, LIGHT_INTENSITY = 0.4f, SPLAY = 0.2f, BEVEL = 1f;
  // 内阴影：{radius, x, y, spread, gray}；第 0 道 LINEAR_BURN，后两道 LINEAR_DODGE
  private static final float[][] INNER = {
      {30f, 0f, 40f, -40f, 0.90196f},
      {10f, 0f, -40f, -40f, 0.15686f},
      {10f, 0f, 40f, -40f, 0.15686f},
  };
  private static final int BLEND_LINEAR_BURN = 4, BLEND_LUMINOSITY = 18;   // renderer.js BLEND 枚举
  // 网页 quality 的缺省值（state.svelte.js）；网页 Figma 玻璃其实不读 quality，这里按比例作用，缺省值 = 与网页完全一致
  private static final float Q_REFRACTION = 46f, Q_DISPERSION = 5f, Q_GLOW = 0.23f;
  private static final float[] BLACK = {0f, 0f, 0f};

  /** 同时留几种尺寸（Dock、胶囊、入场鼓包时的半超采样各一套），同 renderer.js maxStatic=4 */
  private static final int MAX_SIZES = 4;

  // ---------- GL 对象 ----------
  private boolean inited;
  private Prog pSolid, pDown, pBlur, pUp, pKnock, pSimple, pCustom, pGlass, pInner, pBgCopy, pPresent;
  private int quadVbo, vao, sampLinear, sampNearest, dummyTex;
  private final LinkedHashMap<String, SizeSet> sizes = new LinkedHashMap<>(8, 0.75f, true);

  // 画质（setQuality）
  private float qRefr = 1f, qDisp = 1f, qGlow = 1f;
  private boolean dark;
  private boolean clampOffscreen;   // 背景越出屏幕的部分：false = 透明（同网页动态壁纸直拷），true = 拉伸边缘像素
  private boolean preserveState = true;

  // 调试 / 对比用：上一次 draw 的瓦片
  private int lastTileTex, lastTileW, lastTileH;

  public GlassGL() {}

  // ======================================================================
  // 公开接口
  // ======================================================================

  /** GL 线程，ES 3.0 上下文已 current */
  public void init() {
    if (inited) return;
    pSolid = prog(GlassShaders.SOLID_COLOR_PAINT_LOOP_BLINN_VERTEX, GlassShaders.SOLID_COLOR_PAINT_LOOP_BLINN_FRAGMENT);
    pDown = prog(GlassShaders.DOWNSCALE_TILE_VERTEX, GlassShaders.DOWNSCALE_TILE_FRAGMENT);
    pBlur = prog(GlassShaders.UNCLAMPED_BLUR_TILE_VERTEX, GlassShaders.UNCLAMPED_BLUR_TILE_FRAGMENT);
    pUp = prog(GlassShaders.UPSCALE_TILE_VERTEX, GlassShaders.UPSCALE_TILE_FRAGMENT);
    pKnock = prog(GlassShaders.MASK_KNOCKOUT_SHADOW_TILE_VERTEX, GlassShaders.MASK_KNOCKOUT_SHADOW_TILE_FRAGMENT);
    pSimple = prog(GlassShaders.BLEND_TILE_SIMPLE_VERTEX, GlassShaders.BLEND_TILE_SIMPLE_FRAGMENT);
    pCustom = prog(GlassShaders.BLEND_TILE_CUSTOM_VERTEX, GlassShaders.BLEND_TILE_CUSTOM_FRAGMENT);
    pGlass = prog(GlassShaders.GLASS_VERTEX, GlassShaders.GLASS_MASKED_FRAGMENT);
    pInner = prog(GlassShaders.MASK_INNER_SHADOW_TILE_VERTEX, GlassShaders.MASK_INNER_SHADOW_TILE_FRAGMENT);
    pBgCopy = prog(BG_COPY_VS, BG_COPY_FS);
    pPresent = prog(PRESENT_VS, PRESENT_FS);

    int[] ids = new int[2];
    GLES30.glGenBuffers(1, ids, 0);
    quadVbo = ids[0];
    GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, quadVbo);
    FloatBuffer q = floats(new float[] {0f, 0f, 1f, 0f, 0f, 1f, 1f, 1f});
    GLES30.glBufferData(GLES30.GL_ARRAY_BUFFER, 8 * 4, q, GLES30.GL_STATIC_DRAW);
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

  /**
   * 画质参数，语义同网页 bareGlass(radius) 的 scale/aberration/glow/supersampling/blur。
   * 注意：网页主页的 Figma 玻璃并不读这些（只吃 strength），quality 也已固定为缺省值（46/5/0.23/0/1）。
   * 这里按「相对缺省值的比例」作用：refraction→折射强度、dispersion→色散、glow→光照强度；缺省值时与网页完全一致。
   * blur、supersampling 网页 Figma 路径同样不用，这里接收但忽略（毛玻璃固定 frost 6，超采样由 dpr 决定）。
   * dark：网页玻璃材质明暗主页相同（暗主页只是 Home 把 Dock 的 strength 固定传 1），这里只记下、不影响渲染。
   */
  public void setQuality(float refraction, float dispersion, float glow, float blur, float supersampling, boolean dark) {
    this.qRefr = Math.max(0f, refraction / Q_REFRACTION);
    this.qDisp = Math.max(0f, dispersion / Q_DISPERSION);
    this.qGlow = Math.max(0f, glow / Q_GLOW);
    this.dark = dark;
  }

  /** 下一次 draw 的整体不透明度（0..1，网页上玻璃宿主的 opacity，如账户胶囊在液滴菜单展开时淡出）；上屏时按预乘乘到覆盖率上 */
  public void setAlpha(float a) { this.alpha = Math.max(0f, Math.min(1f, a)); }
  private float alpha = 1f;

  /** 背景越出屏幕的部分怎么取：false（缺省）= 透明，同网页动态壁纸；true = 拉伸屏幕边缘像素 */
  public void setClampOffscreen(boolean clamp) { this.clampOffscreen = clamp; }

  /** draw 结束时是否把改过的 GL 状态恢复原样（缺省 true；外壳自己每次都重设状态时可关掉省几十次 glGet） */
  public void setPreserveState(boolean preserve) { this.preserveState = preserve; }

  /** 调试：上一次 draw 的瓦片纹理（RGBA8 预乘，第 0 行 = 瓦片顶边）及尺寸；仅在下一次 draw 之前有效 */
  public int debugTileTexture() { return lastTileTex; }
  public int debugTileWidth() { return lastTileW; }
  public int debugTileHeight() { return lastTileH; }

  /**
   * 在当前绑定的帧缓冲（屏幕，bgW×bgH，已画好壁纸）上画一块玻璃。
   * bgTex：玻璃背后的画面（壁纸 + 主页暗角，屏幕同尺寸 RGBA8，GL 原点左下）。
   * x,y,w,h：玻璃矩形（物理像素，原点左上）；radiusPx 圆角（物理像素）；strength 0..1；dpr = 物理 px / CSS px。
   * 只改玻璃形状内部的像素（边缘一像素按覆盖率抗锯齿，同网页 clip-path）。
   */
  public void draw(int bgTex, int bgW, int bgH, float x, float y, float w, float h, float radiusPx, float strength, float dpr) {
    if (!inited || !(w > 0f) || !(h > 0f) || !(dpr > 0f) || bgW <= 0 || bgH <= 0) return;
    // FigmaGlass.svelte：几何按 CSS px；r = min(radius, w/2, h/2)；dims() 的超采样规则
    final float gw = w / dpr, gh = h / dpr, gx = x / dpr, gy = y / dpr;
    final float r = Math.max(0f, Math.min(radiusPx / dpr, Math.min(gw / 2f, gh / 2f)));
    final float dprC = Math.min(4f, dpr);
    final boolean ramp = strength < 1f;
    final float S = (!ramp && dprC <= 2f) ? dprC * 2f : dprC;
    final float st = Math.max(0f, Math.min(1f, strength));

    if (preserveState) saveState();
    try {
      final int screenFbo = preserveState ? sDrawFbo : currentDrawFbo();
      SizeSet ss = sizeSet(gw, gh, r, S);
      GLES30.glDisable(GLES30.GL_DEPTH_TEST);
      GLES30.glDisable(GLES30.GL_STENCIL_TEST);
      GLES30.glDisable(GLES30.GL_CULL_FACE);
      GLES30.glDisable(GLES30.GL_DITHER);
      GLES30.glDisable(GLES30.GL_SCISSOR_TEST);
      scissorOn = false;
      GLES30.glColorMask(true, true, true, true);
      GLES30.glBindVertexArray(vao);
      GLES30.glEnableVertexAttribArray(0);
      curBlend = -1;
      curProg = null;
      if (!ss.built) buildStatic(ss);
      renderFrame(ss, bgTex, bgW, bgH, gx - M, gy - M, st, dpr, screenFbo, x, y, w, h, r * dpr);
      lastTileTex = ss.f1.id;
      lastTileW = ss.PW;
      lastTileH = ss.PH;
    } finally {
      if (preserveState) restoreState();
      else {
        GLES30.glBindVertexArray(0);
        GLES30.glUseProgram(0);
      }
    }
  }

  public void release() {
    if (!inited) return;
    for (SizeSet s : sizes.values()) releaseSet(s);
    sizes.clear();
    Prog[] ps = {pSolid, pDown, pBlur, pUp, pKnock, pSimple, pCustom, pGlass, pInner, pBgCopy, pPresent};
    for (Prog p : ps) if (p != null) GLES30.glDeleteProgram(p.id);
    GLES30.glDeleteBuffers(1, new int[] {quadVbo}, 0);
    GLES30.glDeleteVertexArrays(1, new int[] {vao}, 0);
    GLES30.glDeleteSamplers(2, new int[] {sampLinear, sampNearest}, 0);
    GLES30.glDeleteTextures(1, new int[] {dummyTex}, 0);
    inited = false;
    lastTileTex = 0;
  }

  // ======================================================================
  // 一帧（render() 第 0–5 步）。静态图层已就绪
  // ======================================================================
  private void renderFrame(SizeSet ss, int bgTex, int bgW, int bgH, float x0, float y0, float strength, float dpr,
                           int screenFbo, float rx, float ry, float rw, float rh, float rPx) {
    final float TW = ss.TW, TH = ss.TH;
    final int PW = ss.PW, PH = ss.PH;

    // 玻璃外接矩形（剪裁形状 = 外扩 bleed 的形状）在瓦片里的像素范围，四周再留 2 像素
    final int bx0 = clampI((int) Math.floor((M - EDGE_BLEED) / TW * PW) - 2, 0, PW);
    final int by0 = clampI((int) Math.floor((M - EDGE_BLEED) / TH * PH) - 2, 0, PH);
    final int bx1 = clampI((int) Math.ceil((M + ss.nw + EDGE_BLEED) / TW * PW) + 2, 0, PW);
    final int by1 = clampI((int) Math.ceil((M + ss.nh + EDGE_BLEED) / TH * PH) + 2, 0, PH);

    // ---- 第 0 步：瓦片 = 背景（壁纸 + 暗角）；同一步里接第 1 步投影、第 2 步 LINEAR_DODGE 填充（mergedPasses 并成一步的那几条）
    target(ss.f1, true);
    blend(B_COPY);
    use(pBgCopy);
    u4f(pBgCopy, "uMap", TW * dpr / bgW, -TH * dpr / bgH, x0 * dpr / bgW, 1f - y0 * dpr / bgH);
    u1i(pBgCopy, "uClamp", clampOffscreen ? 1 : 0);
    bindTex(0, bgTex, sampLinear);
    drawQuad();
    // 第 1 步：投影（NORMAL）：maskKnockoutShadowTile（阴影 × 形状外）PREMULTIPLIED 叠上。
    // 「阴影 × 形状外」只和尺寸有关，已在静态图层里按原件算好（同一着色器、逐值相同），这里原样叠（blendTileSimple，alpha 1）
    blend(B_PREMUL);
    use(pSimple);
    u4f(pSimple, "fgU.quad", 0f, 0f, 1f, 1f);
    u1f(pSimple, "fgU.alpha", 1f);
    bindTex(0, ss.shadowK.id, sampNearest);
    drawQuad();
    // 第 2 步 fills[0]：LINEAR_DODGE（cacheFills 的那张纹理 = 形状 × 颜色；这里直接按同样的混合画形状）
    blend(B_DODGE);
    fan(ss, ss.mainPoly, new float[] {FILL_DODGE_GRAY, FILL_DODGE_GRAY, FILL_DODGE_GRAY}, 1f, 1f);

    // ---- 第 2 步 fills[1]：LUMINOSITY → blendTileCustom（读此刻的瓦片 F1、写另一张 F2，即原版的 swap）
    target(ss.f2, true);
    blend(B_COPY);
    use(pCustom);
    u4f(pCustom, "fgU.quad", 0f, 0f, 1f, 1f);
    u1i(pCustom, "fgU.type", BLEND_LUMINOSITY);
    u1f(pCustom, "fgU.alpha", 1f);
    bindTex(0, ss.lum.id, sampNearest);
    bindTex(1, ss.f1.id, sampNearest);
    drawQuad();

    // ---- 第 3 步：Glass Effect：背景（F2）→（必要时降采样）→ 三角核模糊 ×2 → glass → 按剪裁遮罩写回
    final float ds = chooseDs(FROST, ss.S);
    Tex src = ss.f2;
    if (ds < 1f) {
      ensureDsTex(ss);
      float cur = 1f;
      int k = 0;
      while (cur > ds + 1e-6f) {
        float next = Math.max(ds, cur / 2f);
        Tex dst = (k++ % 2 == 0) ? ss.dsA : ss.dsB;
        target(dst, true);
        clear();
        blend(B_COPY);
        use(pDown);
        float[] qn = centered(next), qc = centered(cur);
        u4f(pDown, "fgU.quad", qn[0], qn[1], qn[2], qn[3]);
        u4f(pDown, "fgU.source", qc[0], qc[1], qc[2], qc[3]);
        bindTex(0, src.id, sampLinear);
        drawQuad();
        src = dst;
        cur = next;
      }
    }
    // 横向模糊的中间结果借用 F1：F1 此后只在第 4 步被整块重写，不再被读
    Tex blurred = blurChain(ss, src, FROST, ds, ss.f1, ss.b);

    // glass（并进 maskBackgroundBlurTile）+ 同一步紧跟 0.4% 黑色剪裁形状填充；只动外接矩形
    target(ss.f2, false);
    scissor(true, bx0, by0, bx1 - bx0, by1 - by0);
    blend(B_COPY);
    use(pGlass);
    glassUniforms(ss, ds, strength);
    bindTex(0, blurred.id, sampLinear);
    bindTex(1, dummyTex, sampLinear);
    bindTex(3, ss.cmask.id, sampNearest);
    drawQuad();
    blend(B_PREMUL);
    fan(ss, ss.clipPoly, BLACK, 0.004f, 1f);

    // ---- 第 4 步：内阴影。LINEAR_BURN → blendTileCustom（F2 → F1），两道 LINEAR_DODGE（预叠成一张）→ blendTileSimple
    target(ss.f1, true);   // 外接矩形外不再被读（最后一步只采形状内），整张作废免得分块 GPU 读回
    scissor(true, bx0, by0, bx1 - bx0, by1 - by0);
    blend(B_COPY);
    use(pCustom);
    u4f(pCustom, "fgU.quad", 0f, 0f, 1f, 1f);
    u1i(pCustom, "fgU.type", BLEND_LINEAR_BURN);
    u1f(pCustom, "fgU.alpha", 1f);
    bindTex(0, ss.inner0.id, sampNearest);
    bindTex(1, ss.f2.id, sampNearest);
    drawQuad();
    blend(B_DODGE);
    use(pSimple);
    u4f(pSimple, "fgU.quad", 0f, 0f, 1f, 1f);
    u1f(pSimple, "fgU.alpha", 1f);
    bindTex(0, ss.inner12.id, sampNearest);
    drawQuad();

    // ---- 第 5 步：上屏。copyTile（线性采样，超采样时恰好 2×2 平均）+ clip-path 圆角裁切（抗锯齿覆盖率），PREMULTIPLIED over
    GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, screenFbo);
    GLES30.glViewport(0, 0, bgW, bgH);
    int sx0 = clampI((int) Math.floor(rx) - 1, 0, bgW), sx1 = clampI((int) Math.ceil(rx + rw) + 1, 0, bgW);
    int syTop = clampI((int) Math.floor(ry) - 1, 0, bgH), syBot = clampI((int) Math.ceil(ry + rh) + 1, 0, bgH);
    if (sx1 <= sx0 || syBot <= syTop) { scissor(false, 0, 0, 0, 0); return; }
    scissor(true, sx0, bgH - syBot, sx1 - sx0, syBot - syTop);
    blend(B_PREMUL);
    use(pPresent);
    u4f(pPresent, "uRect", rx, ry, rw, rh);
    u2f(pPresent, "uScreen", bgW, bgH);
    u4f(pPresent, "uTile", x0, y0, TW, TH);
    u1f(pPresent, "uDpr", dpr);
    u1f(pPresent, "uRadius", rPx);
    u1f(pPresent, "uAlpha", alpha);
    bindTex(0, ss.f1.id, sampLinear);
    drawQuad();
    scissor(false, 0, 0, 0, 0);
  }

  private void glassUniforms(SizeSet ss, float ds, float strength) {
    final float TW = ss.TW, TH = ss.TH;
    final float cr = Math.min(ss.nr, Math.min(ss.nw, ss.nh) / 2f);   // main.r 已是 min(r, w/2, h/2)
    final float refraction = REFRACTION * qRefr * strength;
    final float dispersion = DISPERSION * qDisp * strength;
    Prog p = pGlass;
    uMat3(p, "fgU.nodeToTileSpace", new float[] {1f / TW, 0f, 0f, 0f, 1f / TH, 0f, M / TW, M / TH, 1f});
    uMat3(p, "fgU.tileToNodeSpace", new float[] {TW, 0f, 0f, 0f, TH, 0f, -M, -M, 1f});
    u4f(p, "fgU.quad", 0f, 0f, 1f, 1f);
    u4f(p, "fgU.cornerRadii", cr, cr, cr, cr);
    u4f(p, "fgU.cornerSmoothings", 0f, 0f, 0f, 0f);   // effectiveSmoothing(w, h, r, 0) = 0
    u4f(p, "fgU.tintColor", 0f, 0f, 0f, 0f);
    u4f(p, "fgU.directCompositeBackgroundColor", 0f, 0f, 0f, 0f);
    u2f(p, "fgU.nodeSpaceCenterPoint", ss.nw / 2f, ss.nh / 2f);
    u1f(p, "fgU.maskTextureSize", 1f);
    u1i(p, "fgU.hasUniformCorners", 1);
    u1f(p, "fgU.tileExpansionScale", ds);
    u1f(p, "fgU.splay", SPLAY);
    u1f(p, "fgU.frameRotation", 0f);
    u1f(p, "fgU.refractionIntensity", refraction);
    u1f(p, "fgU.refractionDistance", DEPTH);
    u1f(p, "fgU.lightIntensity", LIGHT_INTENSITY * qGlow);
    u1f(p, "fgU.lightAngle", (float) (LIGHT_ANGLE_DEG * Math.PI / 180.0));
    u1f(p, "fgU.bevelSize", BEVEL);
    u1f(p, "fgU.chromaticAberration", dispersion * 0.2f);
    u1i(p, "fgU.directComposite", 0);
    u1i(p, "fgU.textureMaskDirectComposite", 0);
  }

  // ======================================================================
  // 静态图层（renderer.js staticLayers）：只取决于尺寸，按尺寸建一次
  // ======================================================================
  private void buildStatic(SizeSet ss) {
    final int PW = ss.PW, PH = ss.PH;
    Tex sA = newTex(PW, PH), sB = newTex(PW, PH), sC = newTex(PW, PH), sU = newTex(PW, PH), sI = newTex(PW, PH);
    try {
      ss.cmask = newTex(PW, PH);
      fillPath(ss, ss.cmask, ss.clipPoly, BLACK, 1f, 1f);
      // cacheFills：非 NORMAL 的填充层。LUMINOSITY 那张要被 blendTileCustom 采样，留纹理；LINEAR_DODGE 每帧直接画（见类注释）
      ss.lum = newTex(PW, PH);
      fillPath(ss, ss.lum, ss.mainPoly, new float[] {FILL_LUM_GRAY, FILL_LUM_GRAY, FILL_LUM_GRAY}, FILL_LUM_OPACITY, 1f);
      // 投影：形状遮罩（临时，画进 sI）、模糊阴影（临时，sU），再按原件 maskKnockoutShadowTile 算出「阴影 × 形状外」存下
      fillPath(ss, sI, ss.mainPoly, BLACK, 1f, 1f);
      Poly sp = makePoly(shapeFor(ss, SHADOW_SPREAD, SHADOW_X, SHADOW_Y));
      Tex sh;
      if (SHADOW_RADIUS > 0f) sh = blurredShape(ss, sp, BLACK, SHADOW_ALPHA, SHADOW_RADIUS, sU, sA, sB, sC);
      else { fillPath(ss, sU, sp, BLACK, SHADOW_ALPHA, 1f); sh = sU; }
      deletePoly(sp);
      ss.shadowK = newTex(PW, PH);
      target(ss.shadowK, true);
      blend(B_COPY);
      use(pKnock);
      u4f(pKnock, "fgU.quad", 0f, 0f, 1f, 1f);
      bindTex(0, sh.id, sampNearest);
      bindTex(1, sI.id, sampNearest);
      drawQuad();
      // 内阴影：(1 − 模糊(外扩平移形状)) × 剪裁遮罩 × 颜色
      ss.inner0 = newTex(PW, PH);
      ss.inner12 = newTex(PW, PH);
      target(ss.inner12, true);
      clear();
      for (int i = 0; i < INNER.length; i++) {
        float[] s = INNER[i];
        Poly ip = makePoly(shapeFor(ss, -s[3], s[1], s[2]));
        Tex U = blurredShape(ss, ip, BLACK, 1f, s[0], sU, sA, sB, sC);
        deletePoly(ip);
        Tex I = i == 0 ? ss.inner0 : sI;
        target(I, true);
        clear();
        blend(B_PREMUL);
        use(pInner);
        u4f(pInner, "fgU.quad", 0f, 0f, 1f, 1f);
        u4f(pInner, "fgU.color", s[4], s[4], s[4], 1f);   // color × alpha（alpha = 1）
        bindTex(0, U.id, sampNearest);
        bindTex(1, ss.cmask.id, sampNearest);
        drawQuad();
        if (i > 0) {
          // 预叠：与每帧 blendTileSimple/LINEAR_DODGE 叠到瓦片上同一混合
          target(ss.inner12, false);
          blend(B_DODGE);
          use(pSimple);
          u4f(pSimple, "fgU.quad", 0f, 0f, 1f, 1f);
          u1f(pSimple, "fgU.alpha", 1f);
          bindTex(0, sI.id, sampNearest);
          drawQuad();
        }
      }
      ss.built = true;
    } finally {
      deleteTex(sA); deleteTex(sB); deleteTex(sC); deleteTex(sU); deleteTex(sI);
    }
  }

  // loop-Blinn 填充（清空目标 → 形状 × 颜色，PREMULTIPLIED）
  private void fillPath(SizeSet ss, Tex t, Poly p, float[] rgb, float alpha, float ds) {
    target(t, true);
    clear();
    blend(B_PREMUL);
    fan(ss, p, rgb, alpha, ds);
  }

  // 形状画到当前目标（solidColorPaintLoopBlinn，变换 = clipMatrix(ds)）；混合由调用方设
  private void fan(SizeSet ss, Poly p, float[] rgb, float alpha, float ds) {
    final float sx = 2f * ds / ss.TW, sy = 2f * ds / ss.TH;
    final float tx = ds * (2f * M / ss.TW - 1f), ty = ds * (2f * M / ss.TH - 1f);
    float[] vt = {sx, 0f, 0f, 0f, sy, 0f, tx, ty, 1f};
    use(pSolid);
    uMat3(pSolid, "fgU.vertexTransform", vt);
    uMat3(pSolid, "fgU.coverTransform", vt);
    u4f(pSolid, "fgU.color", rgb[0], rgb[1], rgb[2], 1f);
    u1f(pSolid, "fgU.alpha", alpha);
    GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, p.vbo);
    GLES30.glVertexAttribPointer(0, 2, GLES30.GL_FLOAT, false, 8, 0);
    GLES30.glDrawArrays(GLES30.GL_TRIANGLES, 0, p.count);
  }

  // 三角核分离模糊：count = 模糊半径 × S × ds
  private Tex blurChain(SizeSet ss, Tex src, float radius, float ds, Tex tA, Tex tB) {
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

  // 形状 → 模糊 → 放大回全分辨率（loopBlinn@低分辨率 → blur×2 → upscaleTile）
  private Tex blurredShape(SizeSet ss, Poly p, float[] rgb, float alpha, float radius, Tex out, Tex sA, Tex sB, Tex sC) {
    final float ds = radius > 0f ? chooseDs(radius, ss.S) : 1f;
    fillPath(ss, sA, p, rgb, alpha, ds);
    if (radius <= 0f) return sA;
    Tex b = blurChain(ss, sA, radius, ds, sB, sC);
    target(out, true);
    clear();
    blend(B_PREMUL);
    use(pUp);
    float[] c = centered(ds);
    u4f(pUp, "fgU.quad", 0f, 0f, 1f, 1f);
    u4f(pUp, "fgU.source", c[0], c[1], c[2], c[3]);
    u1i(pUp, "fgU.preserveOpaqueDitherAlpha", 1);
    bindTex(0, b.id, sampLinear);
    drawQuad();
    return out;
  }

  private static float chooseDs(float blurRadius, float S) {
    float c = blurRadius * S;
    return c > 32f ? 32f / c : 1f;
  }

  private static float[] centered(float ds) {
    return new float[] {0.5f - ds / 2f, 0.5f - ds / 2f, 0.5f + ds / 2f, 0.5f + ds / 2f};
  }

  // ======================================================================
  // 尺寸缓存
  // ======================================================================
  private static final class Tex {
    final int id, fbo, w, h;
    Tex(int id, int fbo, int w, int h) { this.id = id; this.fbo = fbo; this.w = w; this.h = h; }
  }

  private static final class Poly {
    final int vbo, count;
    Poly(int vbo, int count) { this.vbo = vbo; this.count = count; }
  }

  private static final class Shape {
    final double x, y, w, h, r, smoothing;
    Shape(double x, double y, double w, double h, double r, double smoothing) {
      this.x = x; this.y = y; this.w = w; this.h = h; this.r = r; this.smoothing = smoothing;
    }
  }

  private static final class SizeSet {
    final float nw, nh, nr, S, TW, TH;
    final int PW, PH;
    Tex f1, f2, b, dsA, dsB;                             // 每帧（dsA/dsB 只在 frost×S > 32 时才建，主页用不到）
    Tex cmask, lum, shadowK, inner0, inner12;            // 静态
    Poly mainPoly, clipPoly;
    boolean built;
    SizeSet(float nw, float nh, float nr, float S) {
      this.nw = nw; this.nh = nh; this.nr = nr; this.S = S;
      TW = nw + 2f * M;
      TH = nh + 2f * M;
      PW = Math.max(1, Math.round(TW * S));
      PH = Math.max(1, Math.round(TH * S));
    }
  }

  private SizeSet sizeSet(float nw, float nh, float nr, float S) {
    String key = nw + "|" + nh + "|" + nr + "|" + S;
    SizeSet ss = sizes.get(key);
    if (ss != null) return ss;
    ss = new SizeSet(nw, nh, nr, S);
    ss.f1 = newTex(ss.PW, ss.PH);
    ss.f2 = newTex(ss.PW, ss.PH);
    ss.b = newTex(ss.PW, ss.PH);
    ss.mainPoly = makePoly(shapeFor(ss, 0f, 0f, 0f));
    ss.clipPoly = makePoly(shapeFor(ss, EDGE_BLEED, 0f, 0f));
    sizes.put(key, ss);
    Iterator<Map.Entry<String, SizeSet>> it = sizes.entrySet().iterator();
    while (sizes.size() > MAX_SIZES && it.hasNext()) {
      Map.Entry<String, SizeSet> e = it.next();
      if (e.getValue() == ss) continue;
      releaseSet(e.getValue());
      it.remove();
    }
    return ss;
  }

  private void ensureDsTex(SizeSet ss) {
    if (ss.dsA == null) ss.dsA = newTex(ss.PW, ss.PH);
    if (ss.dsB == null) ss.dsB = newTex(ss.PW, ss.PH);
  }

  private void releaseSet(SizeSet s) {
    deleteTex(s.f1); deleteTex(s.f2); deleteTex(s.b); deleteTex(s.dsA); deleteTex(s.dsB);
    deleteTex(s.cmask); deleteTex(s.lum); deleteTex(s.shadowK); deleteTex(s.inner0); deleteTex(s.inner12);
    deletePoly(s.mainPoly);
    deletePoly(s.clipPoly);
    if (lastTileTex != 0 && s.f1 != null && lastTileTex == s.f1.id) lastTileTex = 0;
  }

  // 形状 = 节点矩形按 spread 外扩（半径同步 +spread）、再平移（renderer.js shapeFor）
  private static Shape shapeFor(SizeSet ss, float spread, float dx, float dy) {
    double r = ss.nr > 0 ? Math.max(0, (double) ss.nr + spread) : 0;
    return new Shape(-spread + dx, -spread + dy, ss.nw + spread * 2.0, ss.nh + spread * 2.0, r, 0);
  }

  // ======================================================================
  // Figma 平滑圆角路径（与本项目 renderer.js 的 cornerParams / squirclePolygon 同一套算法，double 计算、float 存）
  // ======================================================================
  private static final class Pts {
    float[] a = new float[1024];
    int n;
    void add(double x, double y) {
      if (n + 2 > a.length) a = java.util.Arrays.copyOf(a, a.length * 2);
      a[n++] = (float) x;
      a[n++] = (float) y;
    }
  }

  private static double rad(double d) { return d * Math.PI / 180.0; }

  private static float[] squirclePolygon(double x, double y, double w, double h, double r0, double smoothing) {
    final int segs = 24;
    final Pts pts = new Pts();
    final double budget = Math.min(w, h) / 2;
    if (r0 <= 0) {
      pts.add(x, y); pts.add(x + w, y); pts.add(x + w, y + h); pts.add(x, y + h);
      return java.util.Arrays.copyOf(pts.a, pts.n);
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
    moveTo(pts, cur, x, y, w - p, 0);
    cubic(pts, cur, x, y, segs, a, 0, a + b, 0, a + b + c, d);
    arcTo(pts, cur, x, y, segs, w - R, R, arc, arc);
    cubic(pts, cur, x, y, segs, d, c, d, b + c, d, a + b + c);
    moveTo(pts, cur, x, y, w, h - p);
    cubic(pts, cur, x, y, segs, 0, a, 0, a + b, -d, a + b + c);
    arcTo(pts, cur, x, y, segs, w - R, h - R, -arc, arc);
    cubic(pts, cur, x, y, segs, -c, d, -(b + c), d, -(a + b + c), d);
    moveTo(pts, cur, x, y, p, h);
    cubic(pts, cur, x, y, segs, -a, 0, -(a + b), 0, -(a + b + c), -d);
    arcTo(pts, cur, x, y, segs, R, h - R, -arc, -arc);
    cubic(pts, cur, x, y, segs, -d, -c, -d, -(b + c), -d, -(a + b + c));
    moveTo(pts, cur, x, y, 0, p);
    cubic(pts, cur, x, y, segs, 0, -a, 0, -(a + b), d, -(a + b + c));
    arcTo(pts, cur, x, y, segs, R, R, arc, -arc);
    cubic(pts, cur, x, y, segs, c, -d, b + c, -d, a + b + c, -d);
    return java.util.Arrays.copyOf(pts.a, pts.n);
  }

  private static void moveTo(Pts pts, double[] cur, double x, double y, double px, double py) {
    cur[0] = px; cur[1] = py;
    pts.add(x + px, y + py);
  }

  private static void cubic(Pts pts, double[] cur, double x, double y, int segs,
                            double x1, double y1, double x2, double y2, double x3, double y3) {
    final double sx = cur[0], sy = cur[1];
    for (int i = 1; i <= segs; i++) {
      double t = (double) i / segs, u = 1 - t;
      double bx = u * u * u * sx + 3 * u * u * t * (sx + x1) + 3 * u * t * t * (sx + x2) + t * t * t * (sx + x3);
      double by = u * u * u * sy + 3 * u * u * t * (sy + y1) + 3 * u * t * t * (sy + y2) + t * t * t * (sy + y3);
      pts.add(x + bx, y + by);
    }
    cur[0] = sx + x3; cur[1] = sy + y3;
  }

  private static void arcTo(Pts pts, double[] cur, double x, double y, int segs, double ox, double oy, double dx, double dy) {
    final double ex = cur[0] + dx, ey = cur[1] + dy;
    double a0 = Math.atan2(cur[1] - oy, cur[0] - ox), a1 = Math.atan2(ey - oy, ex - ox);
    while (a1 < a0) a1 += Math.PI * 2;
    final double rr = Math.hypot(cur[0] - ox, cur[1] - oy);
    for (int i = 1; i <= segs; i++) {
      double t = a0 + ((a1 - a0) * i) / segs;
      pts.add(x + ox + rr * Math.cos(t), y + oy + rr * Math.sin(t));
    }
    cur[0] = ex; cur[1] = ey;
  }

  // 扇形三角化（同 renderer.js fillPathDraws：三角形 (p0, pi, pi+1)）
  private Poly makePoly(Shape s) {
    float[] pts = squirclePolygon(s.x, s.y, s.w, s.h, s.r, s.smoothing);
    int n = pts.length / 2;
    float[] v = new float[Math.max(0, n - 2) * 6];
    int o = 0;
    for (int i = 1; i < n - 1; i++) {
      v[o++] = pts[0]; v[o++] = pts[1];
      v[o++] = pts[i * 2]; v[o++] = pts[i * 2 + 1];
      v[o++] = pts[i * 2 + 2]; v[o++] = pts[i * 2 + 3];
    }
    int[] ids = new int[1];
    GLES30.glGenBuffers(1, ids, 0);
    GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, ids[0]);
    GLES30.glBufferData(GLES30.GL_ARRAY_BUFFER, v.length * 4, floats(v), GLES30.GL_STATIC_DRAW);
    return new Poly(ids[0], v.length / 2);
  }

  private void deletePoly(Poly p) {
    if (p != null) GLES30.glDeleteBuffers(1, new int[] {p.vbo}, 0);
  }

  // ======================================================================
  // GL 小工具
  // ======================================================================
  private static final int B_COPY = 0, B_PREMUL = 1, B_DODGE = 2;
  private int curBlend = -1;
  private Prog curProg;

  private void blend(int mode) {
    if (mode == curBlend) return;
    curBlend = mode;
    if (mode == B_COPY) { GLES30.glDisable(GLES30.GL_BLEND); return; }
    GLES30.glEnable(GLES30.GL_BLEND);
    GLES30.glBlendEquationSeparate(GLES30.GL_FUNC_ADD, GLES30.GL_FUNC_ADD);
    if (mode == B_PREMUL) {
      GLES30.glBlendFuncSeparate(GLES30.GL_ONE, GLES30.GL_ONE_MINUS_SRC_ALPHA, GLES30.GL_ONE, GLES30.GL_ONE_MINUS_SRC_ALPHA);
    } else {
      // LINEAR_DODGE：颜色 one/one，alpha one/one-minus-src-alpha（figma-shaders.js 管线原件）
      GLES30.glBlendFuncSeparate(GLES30.GL_ONE, GLES30.GL_ONE, GLES30.GL_ONE, GLES30.GL_ONE_MINUS_SRC_ALPHA);
    }
  }

  private void use(Prog p) {
    if (p == curProg) return;
    curProg = p;
    GLES30.glUseProgram(p.id);
  }

  private void target(Tex t, boolean invalidate) {
    GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, t.fbo);
    GLES30.glViewport(0, 0, t.w, t.h);
    scissor(false, 0, 0, 0, 0);
    if (invalidate) GLES30.glInvalidateFramebuffer(GLES30.GL_FRAMEBUFFER, 1, ATTACH0, 0);
  }

  private static final int[] ATTACH0 = {GLES30.GL_COLOR_ATTACHMENT0};
  private boolean scissorOn;

  private void scissor(boolean on, int x, int y, int w, int h) {
    if (on) {
      if (!scissorOn) GLES30.glEnable(GLES30.GL_SCISSOR_TEST);
      GLES30.glScissor(x, y, w, h);
    } else if (scissorOn) {
      GLES30.glDisable(GLES30.GL_SCISSOR_TEST);
    }
    scissorOn = on;
  }

  private void clear() {
    GLES30.glClearColor(0f, 0f, 0f, 0f);
    GLES30.glClear(GLES30.GL_COLOR_BUFFER_BIT);
  }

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

  private Tex newTex(int w, int h) {
    int[] ids = new int[1];
    GLES30.glGenTextures(1, ids, 0);
    int t = ids[0];
    GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, t);
    GLES30.glTexStorage2D(GLES30.GL_TEXTURE_2D, 1, GLES30.GL_RGBA8, w, h);
    // 采样方式由采样器对象决定；纹理自身参数设成完整（无 mipmap）以防采样器没绑上
    GLES30.glTexParameteri(GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_MIN_FILTER, GLES30.GL_NEAREST);
    GLES30.glTexParameteri(GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_MAG_FILTER, GLES30.GL_NEAREST);
    GLES30.glTexParameteri(GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_WRAP_S, GLES30.GL_CLAMP_TO_EDGE);
    GLES30.glTexParameteri(GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_WRAP_T, GLES30.GL_CLAMP_TO_EDGE);
    GLES30.glGenFramebuffers(1, ids, 0);
    int f = ids[0];
    GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, f);
    GLES30.glFramebufferTexture2D(GLES30.GL_FRAMEBUFFER, GLES30.GL_COLOR_ATTACHMENT0, GLES30.GL_TEXTURE_2D, t, 0);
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

  // ---------- 程序 ----------
  private static final class Prog {
    final int id;
    private final java.util.HashMap<String, Integer> locs = new java.util.HashMap<>();
    Prog(int id) { this.id = id; }
    int loc(String n) {
      Integer l = locs.get(n);
      if (l == null) { l = GLES30.glGetUniformLocation(id, n); locs.put(n, l); }
      return l;
    }
  }

  private static int compile(int type, String src) {
    int s = GLES30.glCreateShader(type);
    GLES30.glShaderSource(s, src);
    GLES30.glCompileShader(s);
    int[] ok = new int[1];
    GLES30.glGetShaderiv(s, GLES30.GL_COMPILE_STATUS, ok, 0);
    if (ok[0] == 0) {
      String log = GLES30.glGetShaderInfoLog(s);
      GLES30.glDeleteShader(s);
      throw new IllegalStateException("GlassGL 着色器编译失败：" + log);
    }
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
    if (ok[0] == 0) {
      String log = GLES30.glGetProgramInfoLog(p);
      GLES30.glDeleteProgram(p);
      throw new IllegalStateException("GlassGL 程序链接失败：" + log);
    }
    Prog pr = new Prog(p);
    GLES30.glUseProgram(p);
    String[] samplers = {"fgTex0", "fgTex1", "fgTex2", "fgMask", "uTex"};
    int[] units = {0, 1, 2, 3, 0};
    for (int i = 0; i < samplers.length; i++) {
      int l = pr.loc(samplers[i]);
      if (l >= 0) GLES30.glUniform1i(l, units[i]);
    }
    GLES30.glUseProgram(0);
    Log.d(TAG, "program ok " + p);
    return pr;
  }

  private static void u1f(Prog p, String n, float v) { int l = p.loc(n); if (l >= 0) GLES30.glUniform1f(l, v); }
  private static void u1i(Prog p, String n, int v) { int l = p.loc(n); if (l >= 0) GLES30.glUniform1i(l, v); }
  private static void u2f(Prog p, String n, float a, float b) { int l = p.loc(n); if (l >= 0) GLES30.glUniform2f(l, a, b); }
  private static void u4f(Prog p, String n, float a, float b, float c, float d) {
    int l = p.loc(n);
    if (l >= 0) GLES30.glUniform4f(l, a, b, c, d);
  }
  // 按列（同 renderer.js packUniforms 的 [[c0],[c1],[c2]]）
  private static void uMat3(Prog p, String n, float[] cols) { int l = p.loc(n); if (l >= 0) GLES30.glUniformMatrix3fv(l, 1, false, cols, 0); }

  // ---------- GL 状态保存 / 恢复 ----------
  private final int[] gi = new int[4];
  private final boolean[] gb = new boolean[4];
  private int sDrawFbo, sReadFbo, sProgram, sVao, sArrayBuf, sActiveTex;
  private final int[] sViewport = new int[4], sScissorBox = new int[4];
  private boolean sScissor, sBlend, sDepth, sStencil, sCull, sDither;
  private int sSrcRGB, sDstRGB, sSrcA, sDstA, sEqRGB, sEqA;
  private final boolean[] sColorMask = new boolean[4];
  private final int[] sTex = new int[4], sSamp = new int[4];

  private int geti(int pname) { GLES30.glGetIntegerv(pname, gi, 0); return gi[0]; }

  private int currentDrawFbo() { return geti(GLES30.GL_DRAW_FRAMEBUFFER_BINDING); }

  private void saveState() {
    sDrawFbo = geti(GLES30.GL_DRAW_FRAMEBUFFER_BINDING);
    sReadFbo = geti(GLES30.GL_READ_FRAMEBUFFER_BINDING);
    GLES30.glGetIntegerv(GLES30.GL_VIEWPORT, sViewport, 0);
    GLES30.glGetIntegerv(GLES30.GL_SCISSOR_BOX, sScissorBox, 0);
    sScissor = GLES30.glIsEnabled(GLES30.GL_SCISSOR_TEST);
    sBlend = GLES30.glIsEnabled(GLES30.GL_BLEND);
    sDepth = GLES30.glIsEnabled(GLES30.GL_DEPTH_TEST);
    sStencil = GLES30.glIsEnabled(GLES30.GL_STENCIL_TEST);
    sCull = GLES30.glIsEnabled(GLES30.GL_CULL_FACE);
    sDither = GLES30.glIsEnabled(GLES30.GL_DITHER);
    sSrcRGB = geti(GLES30.GL_BLEND_SRC_RGB);
    sDstRGB = geti(GLES30.GL_BLEND_DST_RGB);
    sSrcA = geti(GLES30.GL_BLEND_SRC_ALPHA);
    sDstA = geti(GLES30.GL_BLEND_DST_ALPHA);
    sEqRGB = geti(GLES30.GL_BLEND_EQUATION_RGB);
    sEqA = geti(GLES30.GL_BLEND_EQUATION_ALPHA);
    GLES30.glGetBooleanv(GLES30.GL_COLOR_WRITEMASK, sColorMask, 0);
    sProgram = geti(GLES30.GL_CURRENT_PROGRAM);
    sVao = geti(GLES30.GL_VERTEX_ARRAY_BINDING);
    sArrayBuf = geti(GLES30.GL_ARRAY_BUFFER_BINDING);
    sActiveTex = geti(GLES30.GL_ACTIVE_TEXTURE);
    for (int u = 0; u < 4; u++) {
      GLES30.glActiveTexture(GLES30.GL_TEXTURE0 + u);
      sTex[u] = geti(GLES30.GL_TEXTURE_BINDING_2D);
      sSamp[u] = geti(GLES30.GL_SAMPLER_BINDING);
    }
    scissorOn = sScissor;
  }

  private void restoreState() {
    GLES30.glBindFramebuffer(GLES30.GL_DRAW_FRAMEBUFFER, sDrawFbo);
    GLES30.glBindFramebuffer(GLES30.GL_READ_FRAMEBUFFER, sReadFbo);
    GLES30.glViewport(sViewport[0], sViewport[1], sViewport[2], sViewport[3]);
    GLES30.glScissor(sScissorBox[0], sScissorBox[1], sScissorBox[2], sScissorBox[3]);
    setCap(GLES30.GL_SCISSOR_TEST, sScissor);
    setCap(GLES30.GL_BLEND, sBlend);
    setCap(GLES30.GL_DEPTH_TEST, sDepth);
    setCap(GLES30.GL_STENCIL_TEST, sStencil);
    setCap(GLES30.GL_CULL_FACE, sCull);
    setCap(GLES30.GL_DITHER, sDither);
    GLES30.glBlendFuncSeparate(sSrcRGB, sDstRGB, sSrcA, sDstA);
    GLES30.glBlendEquationSeparate(sEqRGB, sEqA);
    GLES30.glColorMask(sColorMask[0], sColorMask[1], sColorMask[2], sColorMask[3]);
    GLES30.glBindVertexArray(sVao);
    GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, sArrayBuf);
    GLES30.glUseProgram(sProgram);
    for (int u = 0; u < 4; u++) {
      GLES30.glActiveTexture(GLES30.GL_TEXTURE0 + u);
      GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, sTex[u]);
      GLES30.glBindSampler(u, sSamp[u]);
    }
    GLES30.glActiveTexture(sActiveTex);
    scissorOn = sScissor;
  }

  private static void setCap(int cap, boolean on) {
    if (on) GLES30.glEnable(cap); else GLES30.glDisable(cap);
  }

  // ======================================================================
  // 本移植自己的两段着色器：第 0 步背景拷贝（外壳的屏幕纹理 → 瓦片）与第 5 步上屏（瓦片 → 屏幕 + 圆角裁切）
  // ======================================================================
  // 瓦片 uv（v=0 = 顶边 = 第 0 行）→ 屏幕纹理坐标（GL 原点左下）：st = uv * uMap.xy + uMap.zw
  private static final String BG_COPY_VS = """
      #version 300 es
      precision highp float;
      layout(location = 0) in vec2 _p2vs_location0;
      out vec2 vUv;
      void main() {
        vUv = _p2vs_location0;
        gl_Position = vec4(_p2vs_location0 * 2.0 - 1.0, 0.0, 1.0);
      }
      """;
  private static final String BG_COPY_FS = """
      #version 300 es
      precision highp float;
      precision highp int;
      uniform highp sampler2D uTex;
      uniform vec4 uMap;
      uniform int uClamp;
      in vec2 vUv;
      layout(location = 0) out vec4 o;
      void main() {
        vec2 st = vUv * uMap.xy + uMap.zw;
        if (uClamp == 0 && (st.x < 0.0 || st.x > 1.0 || st.y < 0.0 || st.y > 1.0)) { o = vec4(0.0); return; }
        o = texture(uTex, st);
      }
      """;
  // 矩形外扩 1 像素画，片元里按圆角矩形符号距离算覆盖率（同 CSS clip-path: inset(M round r) 的抗锯齿边）
  private static final String PRESENT_VS = """
      #version 300 es
      precision highp float;
      layout(location = 0) in vec2 _p2vs_location0;
      uniform vec4 uRect;
      uniform vec2 uScreen;
      out vec2 vPx;
      void main() {
        vec2 px = uRect.xy - 1.0 + _p2vs_location0 * (uRect.zw + 2.0);
        vPx = px;
        gl_Position = vec4(px.x / uScreen.x * 2.0 - 1.0, 1.0 - px.y / uScreen.y * 2.0, 0.0, 1.0);
      }
      """;
  private static final String PRESENT_FS = """
      #version 300 es
      precision highp float;
      uniform highp sampler2D uTex;
      uniform vec4 uRect;
      uniform vec4 uTile;
      uniform float uDpr;
      uniform float uRadius;
      uniform float uAlpha;
      in vec2 vPx;
      layout(location = 0) out vec4 o;
      void main() {
        vec2 hb = uRect.zw * 0.5;
        vec2 q = abs(vPx - (uRect.xy + hb)) - hb + uRadius;
        float sd = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - uRadius;
        float cov = clamp(0.5 - sd, 0.0, 1.0);
        if (cov <= 0.0) { discard; }
        vec2 uv = (vPx / uDpr - uTile.xy) / uTile.zw;
        o = texture(uTex, uv) * (cov * uAlpha);
      }
      """;
}
