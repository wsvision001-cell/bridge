package com.claudebridge.app.nh;

/** 果冻玻璃的着色器。由 web/src/components/collab/glass/jelly/glsl.mjs 从网页那份（wgsl.js）转写，别手改：改 wgsl.js 再重新生成 */
final class JellyShaders {
    private JellyShaders() {}
    static final int FIELDS = 19, ITEM = 10, MATERIAL = 9;
    static final int VIEW = 0, HOST = 1, BOX = 2, BOW = 3, MISC = 4, PULL = 5, TOUCH = 6, UNDER = 7, FILLS = 8, SAFE = 9;
    static final String DOWN_FS = """
            #version 300 es
            precision highp float;
            uniform highp sampler2D bg;
            uniform vec4 u[3];
            layout(location = 0) out vec4 fragOut;
            float sel(float a, float b, bool c) { return c ? b : a; }
            vec3 at(vec2 uv) { return textureLod(bg, uv, 0.0).rgb; }
            vec4 down(vec2 px) {
              vec2 q = px / u[2].xy;
              vec2 uv = q * u[0].xy + u[0].zw;
              vec2 o = u[0].xy / u[2].xy;
              vec3 c = at(uv) * 0.125;
              c += (at(uv + o * vec2(-0.5, -0.5)) + at(uv + o * vec2(0.5, -0.5)) + at(uv + o * vec2(-0.5, 0.5)) + at(uv + o * vec2(0.5, 0.5))) * 0.125;
              c += (at(uv + o * vec2(-1.0, 0.0)) + at(uv + o * vec2(1.0, 0.0)) + at(uv + o * vec2(0.0, -1.0)) + at(uv + o * vec2(0.0, 1.0))) * 0.0625;
              c += (at(uv + o * vec2(-1.0, -1.0)) + at(uv + o * vec2(1.0, -1.0)) + at(uv + o * vec2(-1.0, 1.0)) + at(uv + o * vec2(1.0, 1.0))) * 0.03125;
              if (u[1].z > 0.5) {
                float e = length((q - vec2(0.5, 0.42)) / vec2(1.25, 0.95));
                c *= 1.0 - u[1].y * clamp((e - u[1].x) / max(0.001, 1.0 - u[1].x), 0.0, 1.0);
              }
              return vec4(c, 1.0);
            }
            void main() { fragOut = down(gl_FragCoord.xy); }
            """;
    static final String DROP_FS = """
            #version 300 es
            precision highp float;
            uniform highp sampler2D bg;
            uniform vec4 u[2];
            layout(location = 0) out vec4 fragOut;
            float sel(float a, float b, bool c) { return c ? b : a; }
            vec3 soft(vec2 uv, float lod) {
              float l = floor(lod);
              vec2 sz = max(vec2(textureSize(bg, 0)) / exp2(l), vec2(1.0));
              vec2 st = uv * sz - 0.5;
              vec2 f = fract(st);
              vec2 i = floor(st);
              vec2 w0 = (1.0 - f) * (1.0 - f) * (1.0 - f) / 6.0;
              vec2 w1 = (4.0 - 6.0 * f * f + 3.0 * f * f * f) / 6.0;
              vec2 w3 = f * f * f / 6.0;
              vec2 w2 = 1.0 - w0 - w1 - w3;
              vec2 g0 = w0 + w1;
              vec2 g1 = w2 + w3;
              vec2 h0 = (i - 0.5 + w1 / g0) / sz;
              vec2 h1 = (i + 1.5 + w3 / g1) / sz;
              return (textureLod(bg, vec2(h0.x, h0.y), lod).rgb * g0.x + textureLod(bg, vec2(h1.x, h0.y), lod).rgb * g1.x) * g0.y
                   + (textureLod(bg, vec2(h0.x, h1.y), lod).rgb * g0.x + textureLod(bg, vec2(h1.x, h1.y), lod).rgb * g1.x) * g1.y;
            }
            float noise(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))) - 0.5; }
            vec4 drop(vec2 px) {
              vec3 c = soft(px / u[0].xy, u[0].z);
              c = mix(c, vec3(u[1].x), u[1].y) + noise(px) / 255.0;
              return vec4(c, 1.0) * u[0].w;
            }
            void main() { fragOut = drop(vec2(gl_FragCoord.x, u[0].y - gl_FragCoord.y)); }
            """;
    static final String CARD_FS = """
            #version 300 es
            precision highp float;
            uniform highp sampler2D bg;
            uniform vec4 u[19];
            uniform vec3 uOrg;
            layout(location = 0) out vec4 fragOut;
            float sel(float a, float b, bool c) { return c ? b : a; }
            vec3 soft(vec2 uv, float lod) {
              float l = floor(lod);
              vec2 sz = max(vec2(textureSize(bg, 0)) / exp2(l), vec2(1.0));
              vec2 st = uv * sz - 0.5;
              vec2 f = fract(st);
              vec2 i = floor(st);
              vec2 w0 = (1.0 - f) * (1.0 - f) * (1.0 - f) / 6.0;
              vec2 w1 = (4.0 - 6.0 * f * f + 3.0 * f * f * f) / 6.0;
              vec2 w3 = f * f * f / 6.0;
              vec2 w2 = 1.0 - w0 - w1 - w3;
              vec2 g0 = w0 + w1;
              vec2 g1 = w2 + w3;
              vec2 h0 = (i - 0.5 + w1 / g0) / sz;
              vec2 h1 = (i + 1.5 + w3 / g1) / sz;
              return (textureLod(bg, vec2(h0.x, h0.y), lod).rgb * g0.x + textureLod(bg, vec2(h1.x, h0.y), lod).rgb * g1.x) * g0.y
                   + (textureLod(bg, vec2(h0.x, h1.y), lod).rgb * g0.x + textureLod(bg, vec2(h1.x, h1.y), lod).rgb * g1.x) * g1.y;
            }
            float noise(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))) - 0.5; }
            float sdRR(vec2 p, vec2 b, float r) {
              vec2 w = abs(p) - b + r;
              return length(max(w, vec2(0.0))) + min(max(w.x, w.y), 0.0) - r;
            }
            vec2 edgeNormal(vec2 p, vec2 b, float r) {
              vec2 w = abs(p) - b + r;
              vec2 s = vec2(sel(-1.0, 1.0, p.x >= 0.0), sel(-1.0, 1.0, p.y >= 0.0));
              if (w.x > 0.0 && w.y > 0.0) { return s * normalize(w); }
              if (w.x > w.y) { return vec2(s.x, 0.0); }
              return vec2(0.0, s.y);
            }
            vec2 warp(vec2 q) {
              vec2 h = u[2].zw;
              vec2 n = clamp(q / h, vec2(-1.0), vec2(1.0));
              float bx = sel(u[3].y, u[3].x, q.x < 0.0) * (1.0 - n.y * n.y);
              float by = sel(u[3].w, u[3].z, q.y < 0.0) * (1.0 - n.x * n.x);
              return q * h / max(h + vec2(bx, by), vec2(1.0));
            }
            vec3 lay(vec2 uv, vec3 c0, float lod) {
              vec3 c = c0;
              if (u[7].y > 0.001) { c = mix(c, soft(uv, max(lod, u[7].x)), u[7].y); }
              if (u[7].w > 0.001) { c = mix(c, soft(uv, max(lod, u[7].z)), u[7].w); }
              c = mix(c, vec3(u[8].x), u[8].y);
              return mix(c, vec3(u[8].z), u[8].w);
            }
            vec2 lobe(vec2 n, vec2 at) {
              vec2 L = vec2(cos(u[13].x), sin(u[13].x));
              float k = dot(n, L);
              float along = dot(at, L);
              return vec2(smoothstep(0.05, 1.0, k) * clamp(0.74 + 0.36 * along, 0.0, 1.1), smoothstep(0.05, 1.0, -k) * clamp(0.74 - 0.36 * along, 0.0, 1.1));
            }
            vec4 card(vec2 px) {
              float S = u[0].x;
              vec2 p = px / S;
              vec2 b = u[2].zw;
              float r = u[4].x;
              vec2 q = p - u[2].xy;
              q.x -= u[4].y * q.y;
              vec2 w = warp(q);
              vec2 pf = p - u[6].xy;
              float dent = exp(-dot(pf, pf) / (2.0 * u[5].y * u[5].y));
              float d = sdRR(w, b, r) + u[5].x * dent;
              float cov = clamp(0.5 - d * S * min(u[1].z, u[1].w), 0.0, 1.0);
              vec2 vp = u[0].zw;
              vec2 pos = u[1].xy + p * u[1].zw;
              float sh = 0.0;
              vec3 shc = vec3(0.0);
              if (cov < 1.0) {
                float k = 1.0 + 0.6 * u[4].z;
                float ds = sdRR(w - vec2(0.0, u[17].y * k), b, r);
                float dc = sdRR(w - vec2(0.0, u[18].y), b, r);
                sh = u[17].x * (1.0 + 0.5 * u[4].z) / (1.0 + exp(1.7 * ds / (u[17].z * k)));
                sh = 1.0 - (1.0 - sh) * (1.0 - u[18].x * 2.0 / (1.0 + exp(1.7 * max(dc, 0.0) / u[18].z)));
                float e = min(min(p.x - u[9].x, p.y - u[9].y), min(u[9].z - p.x, u[9].w - p.y));
                sh *= smoothstep(0.0, 10.0, e);
                if (sh > 0.002) { shc = textureLod(bg, pos / vp, 4.0).rgb * u[17].w; }
              }
              if (cov <= 0.0) { return vec4(shc, 1.0) * (sh * u[0].y); }
              vec2 n = edgeNormal(w, b, r);
              float dep = max(0.0, -d);
              float band = min(u[10].x, r * 0.95);
              float x = 1.0 - clamp(dep / band, 0.0, 1.0);
              float disp = u[10].y * x * x * x * (0.5 + 0.5 * x * x * x);
              vec2 look = pos - pf * u[1].zw * dent * u[6].z * u[15].w;
              vec2 nn = n * u[1].zw;
              vec2 uvb = (look - nn * disp * 0.6) / vp;
              vec3 body = lay(uvb, soft(uvb, u[11].x), u[11].x);
              if (x > 0.0) {
                float l = u[10].w + 1.4 * x * x;
                float ca = u[10].z * disp;
                vec2 ur = (look - nn * (disp - ca)) / vp;
                vec2 ug = (look - nn * disp) / vp;
                vec2 ub = (look - nn * (disp + ca)) / vp;
                float cr = lay(ur, textureLod(bg, ur, l).rgb, l).r;
                float cg = lay(ug, textureLod(bg, ug, l).rgb, l).g;
                float cb = lay(ub, textureLod(bg, ub, l).rgb, l).b;
                body = mix(body, vec3(cr, cg, cb), smoothstep(0.0, 0.8, x));
              }
              vec3 luma = vec3(0.2126, 0.7152, 0.0722);
              body = max(vec3(0.0), mix(vec3(dot(body, luma)), body, u[11].y));
              vec3 wide = lay(pos / vp, textureLod(bg, pos / vp, u[11].x + 1.5).rgb, u[11].x + 1.5);
              float milk = mix(u[11].w, u[11].z, smoothstep(0.32, 0.92, dot(wide, luma))) * mix(1.0, u[12].w, smoothstep(0.0, 1.0, x)) * (1.0 - 0.35 * u[4].w);
              body = mix(body, u[12].rgb, milk);
              float yn = clamp((w.y + b.y) / (2.0 * b.y), 0.0, 1.0);
              vec2 lb = lobe(n, w / b);
              body *= 1.0 - u[15].x * x * x * (1.0 - 0.75 * lb.x) - 0.12 * u[4].w;
              body += u[15].y * (0.5 - yn);
              body += u[15].z * lb.y * x * x * (1.0 - x) * 4.0;
              float ik = sel(mix(u[16].z, u[16].w, (yn - u[16].y) / max(0.001, 1.0 - u[16].y)), mix(u[16].x, u[16].z, yn / max(0.001, u[16].y)), yn < u[16].y);
              body *= 1.0 - clamp(ik, 0.0, 1.0);
              float spot = u[6].z * exp(-dot(pf, pf) / (2.0 * u[6].w * u[6].w));
              float spotW = u[6].z * exp(-dot(pf, pf) / (12.0 * u[6].w * u[6].w));
              float I = u[13].z + u[13].y * lb.x + u[13].w * lb.y + 0.55 * spotW;
              float aa = 0.5 / S;
              float edge = 1.0 - smoothstep(u[14].x - aa, u[14].x + aa, dep);
              float halo = u[14].z * exp(-dep / u[14].y);
              float lit = clamp(I * (edge + halo) + spot * 0.34, 0.0, 1.0);
              body = mix(body, vec3(1.0), lit);
              body += noise(px) / 255.0;
              float a = cov + sh * (1.0 - cov);
              return vec4(clamp(body, vec3(0.0), vec3(1.0)) * cov + shc * sh * (1.0 - cov), a) * u[0].y;
            }
            void main() { fragOut = card(vec2(gl_FragCoord.x - uOrg.x, uOrg.z - gl_FragCoord.y - uOrg.y) / vec2(u[1].zw)); }
            """;
}
