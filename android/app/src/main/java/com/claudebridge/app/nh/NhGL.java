package com.claudebridge.app.nh;

import android.graphics.Bitmap;
import android.opengl.GLES30;
import android.opengl.GLUtils;
import android.util.Log;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;

/**
 * 原生主页（实验）的 GL 小工具：编译着色器、单位方块、三个着色器（贴图 / 壁纸+暗角 / 最终合成），离屏缓冲。
 * 坐标一律物理像素、原点左上；顶点着色器里换成 NDC（y 翻转）。贴图预乘 alpha。
 */
final class NhGL {
    static final String TAG = "BridgeNH";

    static int compile(String vs, String fs, String label) {
        int v = shader(GLES30.GL_VERTEX_SHADER, vs, label + ".vs");
        int f = shader(GLES30.GL_FRAGMENT_SHADER, fs, label + ".fs");
        int p = GLES30.glCreateProgram();
        GLES30.glAttachShader(p, v);
        GLES30.glAttachShader(p, f);
        GLES30.glBindAttribLocation(p, 0, "a_pos");
        GLES30.glLinkProgram(p);
        int[] ok = new int[1];
        GLES30.glGetProgramiv(p, GLES30.GL_LINK_STATUS, ok, 0);
        if (ok[0] == 0) Log.e(TAG, "link " + label + ": " + GLES30.glGetProgramInfoLog(p));
        GLES30.glDeleteShader(v);
        GLES30.glDeleteShader(f);
        return p;
    }

    private static int shader(int type, String src, String label) {
        int s = GLES30.glCreateShader(type);
        GLES30.glShaderSource(s, src);
        GLES30.glCompileShader(s);
        int[] ok = new int[1];
        GLES30.glGetShaderiv(s, GLES30.GL_COMPILE_STATUS, ok, 0);
        if (ok[0] == 0) Log.e(TAG, "compile " + label + ": " + GLES30.glGetShaderInfoLog(s));
        return s;
    }

    // —— 单位方块（0..1），两个三角形条带 ——
    private int vao, vbo;
    void initQuad() {
        float[] q = { 0, 0, 1, 0, 0, 1, 1, 1 };
        FloatBuffer fb = ByteBuffer.allocateDirect(q.length * 4).order(ByteOrder.nativeOrder()).asFloatBuffer();
        fb.put(q).position(0);
        int[] a = new int[1];
        GLES30.glGenVertexArrays(1, a, 0); vao = a[0];
        GLES30.glGenBuffers(1, a, 0); vbo = a[0];
        GLES30.glBindVertexArray(vao);
        GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, vbo);
        GLES30.glBufferData(GLES30.GL_ARRAY_BUFFER, q.length * 4, fb, GLES30.GL_STATIC_DRAW);
        GLES30.glEnableVertexAttribArray(0);
        GLES30.glVertexAttribPointer(0, 2, GLES30.GL_FLOAT, false, 0, 0);
        GLES30.glBindVertexArray(0);
        GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, 0);
    }
    void drawQuad() {
        GLES30.glBindVertexArray(vao);
        GLES30.glDrawArrays(GLES30.GL_TRIANGLE_STRIP, 0, 4);
        GLES30.glBindVertexArray(0);
    }
    void releaseQuad() {
        GLES30.glDeleteBuffers(1, new int[]{ vbo }, 0);
        GLES30.glDeleteVertexArrays(1, new int[]{ vao }, 0);
    }

    // —— 着色器 ——
    // 矩形四边形：u_rect = (x, y, w, h) 物理像素，u_view = 画面尺寸
    static final String VS_RECT = "#version 300 es\n"
            + "layout(location=0) in vec2 a_pos;\n"
            + "uniform vec4 u_rect; uniform vec2 u_view; uniform vec4 u_uv;\n"
            + "out vec2 v_uv; out vec2 v_px;\n"
            + "void main(){ vec2 p = u_rect.xy + a_pos * u_rect.zw; v_px = p;\n"
            + "  v_uv = mix(u_uv.xy, u_uv.zw, a_pos);\n"
            + "  gl_Position = vec4(p.x / u_view.x * 2.0 - 1.0, 1.0 - p.y / u_view.y * 2.0, 0.0, 1.0); }\n";

    // 贴图：预乘 alpha × 整体透明度
    static final String FS_SPRITE = "#version 300 es\nprecision mediump float;\n"
            + "in vec2 v_uv; uniform sampler2D u_tex; uniform float u_alpha; out vec4 o;\n"
            + "void main(){ o = texture(u_tex, v_uv) * u_alpha; }\n";

    // 壁纸 cover 铺满 + 主页暗角（.wp-veil：radial-gradient(125% 95% at 50% 42%, transparent 52%, rgba(0,0,0,.38) 100%)）
    // u_veil = 0 时只铺壁纸（交给网页当静态壁纸的快照：网页自己再叠暗角）。
    // u_fade < 1：壁纸第一次出画面时从主页底色（月尘定义里的 css 竖向渐变 g0→g1(49%)→g2）浮现，同网页 canvas 的 .7s 淡入
    static final String FS_WALL = "#version 300 es\nprecision highp float;\n"
            + "in vec2 v_uv; in vec2 v_px; uniform sampler2D u_tex; uniform vec2 u_view; uniform float u_veil;\n"
            + "uniform float u_fade; uniform vec3 u_g0; uniform vec3 u_g1; uniform vec3 u_g2; out vec4 o;\n"
            + "void main(){\n"
            + "  vec3 c = texture(u_tex, v_uv).rgb;\n"
            + "  if (u_fade < 1.0) { float y = v_px.y / u_view.y; vec3 g = y < 0.49 ? mix(u_g0, u_g1, y / 0.49) : mix(u_g1, u_g2, (y - 0.49) / 0.51); c = mix(g, c, u_fade); }\n"
            + "  vec2 d = (v_px - vec2(0.5, 0.42) * u_view) / (vec2(1.25, 0.95) * u_view);\n"
            + "  float a = 0.38 * clamp((length(d) - 0.52) / 0.48, 0.0, 1.0) * u_veil;\n"
            + "  o = vec4(c * (1.0 - a), 1.0); }\n";

    // 最终合成（只在转场时用）：主页离屏图以 u_origin 为原点放大 u_scale 倍、压暗到 u_dim（叠在黑上），
    // 再在 u_hole 圆角矩形里挖洞（洞里透出底下 WebView 的分页），洞里先盖一层 u_cover 浓度的黑（分页还没画好 / 内容浮现）
    static final String FS_COMPOSE = "#version 300 es\nprecision highp float;\n"
            + "in vec2 v_px; uniform sampler2D u_tex; uniform vec2 u_view; uniform vec2 u_origin; uniform float u_scale; uniform float u_dim;\n"
            + "uniform vec4 u_hole; uniform float u_radius; uniform float u_cover; out vec4 o;\n"
            + "float sdRound(vec2 p, vec2 b, float r){ vec2 q = abs(p) - b + r; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r; }\n"
            + "void main(){ vec2 q = u_origin + (v_px - u_origin) / u_scale;\n"
            + "  vec2 uv = q / u_view; uv.y = 1.0 - uv.y;\n"
            + "  vec4 home = vec4(texture(u_tex, uv).rgb * u_dim, 1.0);\n"
            + "  vec2 hc = u_hole.xy + u_hole.zw * 0.5;\n"
            + "  float r = min(u_radius, 0.5 * min(u_hole.z, u_hole.w));\n"
            + "  float sd = sdRound(v_px - hc, u_hole.zw * 0.5, r);\n"
            + "  float cov = u_hole.z > 0.5 ? clamp(0.5 - sd, 0.0, 1.0) : 0.0;\n"
            + "  o = mix(home, vec4(0.0, 0.0, 0.0, u_cover), cov); }\n";

    // —— 离屏缓冲 ——
    static final class Fbo {
        int fb, tex, w, h;
        void ensure(int W, int H) {
            if (W == w && H == h && fb != 0) return;
            release();
            w = W; h = H;
            int[] a = new int[1];
            GLES30.glGenTextures(1, a, 0); tex = a[0];
            GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, tex);
            GLES30.glTexImage2D(GLES30.GL_TEXTURE_2D, 0, GLES30.GL_RGBA8, w, h, 0, GLES30.GL_RGBA, GLES30.GL_UNSIGNED_BYTE, null);
            texParams(GLES30.GL_LINEAR);
            GLES30.glGenFramebuffers(1, a, 0); fb = a[0];
            GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, fb);
            GLES30.glFramebufferTexture2D(GLES30.GL_FRAMEBUFFER, GLES30.GL_COLOR_ATTACHMENT0, GLES30.GL_TEXTURE_2D, tex, 0);
            GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, 0);
            GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, 0);
        }
        void release() {
            if (fb != 0) GLES30.glDeleteFramebuffers(1, new int[]{ fb }, 0);
            if (tex != 0) GLES30.glDeleteTextures(1, new int[]{ tex }, 0);
            fb = tex = w = h = 0;
        }
    }

    static void texParams(int filter) {
        GLES30.glTexParameteri(GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_MIN_FILTER, filter);
        GLES30.glTexParameteri(GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_MAG_FILTER, filter);
        GLES30.glTexParameteri(GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_WRAP_S, GLES30.GL_CLAMP_TO_EDGE);
        GLES30.glTexParameteri(GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_WRAP_T, GLES30.GL_CLAMP_TO_EDGE);
    }

    /** 位图 → 纹理（GLUtils 上传的是预乘数据，第 0 行在 v=0） */
    static int upload(Bitmap b, int reuse) {
        int t = reuse;
        if (t == 0) { int[] a = new int[1]; GLES30.glGenTextures(1, a, 0); t = a[0]; }
        GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, t);
        texParams(GLES30.GL_LINEAR);
        GLUtils.texImage2D(GLES30.GL_TEXTURE_2D, 0, b, 0);
        GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, 0);
        return t;
    }

    static void deleteTex(int t) { if (t != 0) GLES30.glDeleteTextures(1, new int[]{ t }, 0); }
}
