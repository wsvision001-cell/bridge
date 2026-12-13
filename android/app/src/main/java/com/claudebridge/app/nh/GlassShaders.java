package com.claudebridge.app.nh;

/**
 * 自动生成，勿手改。Figma「Clear Glass」原件着色器（web/src/visuals/modules/figma-glass/figma-shaders.js，
 * Figma 运行时截获的 WGSL）经 naga 31（npm naga-wasm 31.1.0）机械翻成 GLSL ES 3.00，只做了下面几处改写：
 * 1. UniformBlock 由 std140 块改成同名结构体的普通 uniform fgU（两阶段同一结构体，链接后共用一份，按 "fgU.字段" 取位置）；
 * 2. 纹理+采样器对 _group_1_binding_{0,2,4}_fs 改名 fgTex0/1/2（采样方式由 GL 采样器对象给，同 renderer.js 的 samplers）；
 * 3. 顶点末尾 naga 的坐标系修正只保留 y 翻转：与原件自己的 y 翻转抵消，瓦片 uv 的 v=0 落在帧缓冲第 0 行
 *    （WebGPU 里 v=0 也是第 0 行 = 顶边），所以全部中间纹理的行序、gl_FragCoord 与原版一致；z 保持原件的 0；
 * 4. GLASS_MASKED_FRAGMENT = glass 片元开头加一行「fgMask.a == 0 就丢弃」：把 maskBackgroundBlurTile（同一 uv、
 *    nearest 采样、COPY 写回）并进 glass，逐像素与先画 G 再按遮罩拷回相同（两边都只量化一次）。
 * 生成脚本见 GlassGL.java 文件头。
 */
final class GlassShaders {
  private GlassShaders() {}
  static final String SOLID_COLOR_PAINT_LOOP_BLINN_VERTEX = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
mat3x3 vertexTransform;
mat3x3 coverTransform;
vec4 color;
float alpha;
float dummyPadding0_;
float dummyPadding1_;
float dummyPadding2_;
};
struct c {
vec2 d;
vec4 e;
};
uniform UniformBlock fgU;
vec2 h = vec2(0.0);
vec2 d = vec2(0.0);
vec4 e = vec4(0.0);
layout(location = 0) in vec2 _p2vs_location0;
smooth out vec2 _vs2fs_location0;
void i() {
vec2 j = h;
d = j;
mat3x3 k = fgU.coverTransform;
vec2 l = h;
vec3 m = (k * vec3(l.x, l.y, 1.0));
e = vec4(m.x, m.y, m.z, 0.0).xywz;
vec4 n = e;
e.y = (n.y * -1.0);
return;
}
void main() {
vec2 o = _p2vs_location0;
h = o;
i();
vec2 p = d;
vec4 q = e;
c _tmp_return = c(p, q);
_vs2fs_location0 = _tmp_return.d;
gl_Position = _tmp_return.e;
gl_Position.y = -gl_Position.y;
return;
}
""";
  static final String SOLID_COLOR_PAINT_LOOP_BLINN_FRAGMENT = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
mat3x3 vertexTransform;
mat3x3 coverTransform;
vec4 color;
float alpha;
float dummyPadding0_;
float dummyPadding1_;
float dummyPadding2_;
};
struct c {
vec4 fig_FragColor;
};
uniform UniformBlock fgU;
vec2 e = vec2(0.0);
vec4 fig_FragColor = vec4(0.0);
smooth in vec2 _vs2fs_location0;
layout(location = 0) out vec4 _fs2p_location0;
void f() {
vec4 h = fgU.color;
float i = fgU.alpha;
fig_FragColor = (h * i);
return;
}
void main() {
vec2 j = _vs2fs_location0;
e = j;
f();
vec4 k = fig_FragColor;
c _tmp_return = c(k);
_fs2p_location0 = _tmp_return.fig_FragColor;
return;
}
""";
  static final String DOWNSCALE_TILE_VERTEX = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
vec4 quad;
vec4 source;
};
struct c {
vec2 d;
vec4 e;
};
uniform UniformBlock fgU;
vec2 h = vec2(0.0);
vec2 d = vec2(0.0);
vec4 e = vec4(0.0);
layout(location = 0) in vec2 _p2vs_location0;
smooth out vec2 _vs2fs_location0;
void i() {
vec4 j = fgU.source;
vec4 k = fgU.source;
vec2 l = h;
d = mix(j.xy, k.zw, l);
vec4 m = fgU.quad;
vec4 n = fgU.quad;
vec2 o = h;
vec2 p = ((mix(m.xy, n.zw, o) * 2.0) - vec2(1.0));
e = vec4(p.x, p.y, 0.0, 1.0);
vec4 q = e;
e.y = (q.y * -1.0);
return;
}
void main() {
vec2 s = _p2vs_location0;
h = s;
i();
vec2 t = d;
vec4 m_1 = e;
c _tmp_return = c(t, m_1);
_vs2fs_location0 = _tmp_return.d;
gl_Position = _tmp_return.e;
gl_Position.y = -gl_Position.y;
return;
}
""";
  static final String DOWNSCALE_TILE_FRAGMENT = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
vec4 quad;
vec4 source;
};
struct c {
vec4 fig_FragColor;
};
uniform highp sampler2D fgTex0;
vec2 f = vec2(0.0);
vec4 fig_FragColor = vec4(0.0);
smooth in vec2 _vs2fs_location0;
layout(location = 0) out vec4 _fs2p_location0;
void h() {
vec2 i = f;
vec4 j = texture(fgTex0, vec2(i));
fig_FragColor = j;
return;
}
void main() {
vec2 k = _vs2fs_location0;
f = k;
h();
vec4 l = fig_FragColor;
c _tmp_return = c(l);
_fs2p_location0 = _tmp_return.fig_FragColor;
return;
}
""";
  static final String UNCLAMPED_BLUR_TILE_VERTEX = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
vec4 quad;
vec2 blurDelta;
float count;
float dummyPadding0_;
};
struct c {
vec2 d;
vec4 e;
};
uniform UniformBlock fgU;
vec2 h = vec2(0.0);
vec2 d = vec2(0.0);
vec4 e = vec4(0.0);
layout(location = 0) in vec2 _p2vs_location0;
smooth out vec2 _vs2fs_location0;
void i() {
vec4 j = fgU.quad;
vec4 k = fgU.quad;
vec2 l = h;
d = mix(j.xy, k.zw, l);
vec2 m = d;
vec2 n = ((m * 2.0) - vec2(1.0));
e = vec4(n.x, n.y, 0.0, 1.0);
vec4 o = e;
e.y = (o.y * -1.0);
return;
}
void main() {
vec2 p = _p2vs_location0;
h = p;
i();
vec2 q = d;
vec4 m_1 = e;
c _tmp_return = c(q, m_1);
_vs2fs_location0 = _tmp_return.d;
gl_Position = _tmp_return.e;
gl_Position.y = -gl_Position.y;
return;
}
""";
  static final String UNCLAMPED_BLUR_TILE_FRAGMENT = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
vec4 quad;
vec2 blurDelta;
float count;
float dummyPadding0_;
};
struct c {
vec4 fig_FragColor;
};
const int d = 64;
uniform UniformBlock fgU;
uniform highp sampler2D fgTex0;
vec2 h = vec2(0.0);
vec4 fig_FragColor = vec4(0.0);
smooth in vec2 _vs2fs_location0;
layout(location = 0) out vec4 _fs2p_location0;
void i() {
float j = 0.0;
vec4 k = vec4(0.0);
float l = 0.0;
int m = 1;
float n = 0.0;
float o = 0.0;
vec2 p = vec2(0.0);
vec2 q = vec2(0.0);
vec2 s = vec2(0.0);
vec2 t = vec2(0.0);
float u = 0.0;
float v = 0.0;
float ac = 0.0;
vec2 ad = vec2(0.0);
vec2 ae = vec2(0.0);
float af = fgU.count;
j = af;
vec2 ah = h;
vec4 ai = texture(fgTex0, vec2(ah));
float aj = j;
k = (ai * aj);
float ak = j;
l = ak;
bool loop_init = true;
while(true) {
if (!loop_init) {
int ch = m;
m = (ch + 2);
}
loop_init = false;
int al = m;
if (!((al < d))) {
break;
}
{
int am = m;
float an = fgU.count;
if ((float(am) > an)) {
{
break;
}
}
int ao = m;
n = float(ao);
float ap = n;
float aq = fgU.count;
o = min((ap + 1.0), aq);
vec2 at = h;
vec2 au = fgU.blurDelta;
float av = n;
p = (at - (au * av));
vec2 aw = h;
vec2 ax = fgU.blurDelta;
float ay = n;
q = (aw + (ax * ay));
vec2 az = h;
vec2 bc = fgU.blurDelta;
float bd = o;
s = (az - (bc * bd));
vec2 be = h;
vec2 bf = fgU.blurDelta;
float bh = o;
t = (be + (bf * bh));
float bi = fgU.count;
float bj = n;
u = (bi - bj);
float bk = fgU.count;
float bl = o;
v = (bk - bl);
float bm = u;
float bn = v;
ac = (bm + bn);
vec2 bo = p;
float bp = u;
vec2 bq = s;
float bs = v;
float bt = ac;
ad = (((bo * bp) + (bq * bs)) / vec2(bt));
vec2 bu = q;
float bv = u;
vec2 bw = t;
float bx = v;
float by = ac;
ae = (((bu * bv) + (bw * bx)) / vec2(by));
vec4 bz = k;
float ca = ac;
vec2 cb = ad;
vec4 cc = texture(fgTex0, vec2(cb));
vec2 cd = ae;
vec4 ce = texture(fgTex0, vec2(cd));
k = (bz + (ca * (cc + ce)));
float cf = l;
float cg = ac;
l = (cf + (2.0 * cg));
}
}
vec4 ci = k;
float cj = l;
fig_FragColor = (ci / vec4(cj));
return;
}
void main() {
vec2 ck = _vs2fs_location0;
h = ck;
i();
vec4 cl = fig_FragColor;
c _tmp_return = c(cl);
_fs2p_location0 = _tmp_return.fig_FragColor;
return;
}
""";
  static final String UPSCALE_TILE_VERTEX = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
vec4 quad;
vec4 source;
int preserveOpaqueDitherAlpha;
float dummyPadding0_;
float dummyPadding1_;
float dummyPadding2_;
};
struct c {
vec2 d;
vec4 e;
};
uniform UniformBlock fgU;
vec2 h = vec2(0.0);
vec2 d = vec2(0.0);
vec4 e = vec4(0.0);
layout(location = 0) in vec2 _p2vs_location0;
smooth out vec2 _vs2fs_location0;
void i() {
vec4 j = fgU.source;
vec4 k = fgU.source;
vec2 l = h;
d = mix(j.xy, k.zw, l);
vec4 m = fgU.quad;
vec4 n = fgU.quad;
vec2 o = h;
vec2 p = ((mix(m.xy, n.zw, o) * 2.0) - vec2(1.0));
e = vec4(p.x, p.y, 0.0, 1.0);
vec4 q = e;
e.y = (q.y * -1.0);
return;
}
void main() {
vec2 s = _p2vs_location0;
h = s;
i();
vec2 t = d;
vec4 m_1 = e;
c _tmp_return = c(t, m_1);
_vs2fs_location0 = _tmp_return.d;
gl_Position = _tmp_return.e;
gl_Position.y = -gl_Position.y;
return;
}
""";
  static final String UPSCALE_TILE_FRAGMENT = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
vec4 quad;
vec4 source;
int preserveOpaqueDitherAlpha;
float dummyPadding0_;
float dummyPadding1_;
float dummyPadding2_;
};
struct c {
vec4 fig_FragColor;
};
const float d = 0.007843;
uniform UniformBlock fgU;
vec4 f = vec4(0.0);
uniform highp sampler2D fgTex0;
vec2 i = vec2(0.0);
vec4 fig_FragColor = vec4(0.0);
smooth in vec2 _vs2fs_location0;
layout(location = 0) out vec4 _fs2p_location0;
float j() {
vec2 k = vec2(0.0);
vec4 l = f;
k = l.xy;
vec2 m = k;
return fract((sin(dot(vec2(12.9898, 78.233), m)) * 43758.547));
}
vec4 n(vec4 o) {
vec4 p = vec4(0.0);
float q = 0.0;
vec4 s = vec4(0.0);
vec4 t = vec4(0.0);
bool local = false;
p = o;
float _e5 = j();
q = ((_e5 - 0.5) * d);
vec4 v = p;
if ((v.w == 0.0)) {
{
vec4 ac = p;
return ac;
}
}
vec4 ad = p;
float ae = q;
s = min(abs((ad + vec4(ae))), vec4(1.0));
int af = fgU.preserveOpaqueDitherAlpha;
vec4 ah = p;
if ((af != 0)) {
local = (ah.w == 1.0);
} else {
local = false;
}
bool _e35 = local;
if (_e35) {
vec4 ai = s;
vec3 aj = ai.xyz;
vec4 ak = p;
t = vec4(aj.x, aj.y, aj.z, ak.w);
} else {
vec4 al = s;
t = al;
}
vec4 am = t;
return am;
}
void an() {
vec2 ao = i;
vec4 ap = texture(fgTex0, vec2(ao));
vec4 _e5 = n(ap);
fig_FragColor = _e5;
return;
}
void main() {
vec4 aq = gl_FragCoord;
vec2 at = _vs2fs_location0;
f = aq;
i = at;
an();
vec4 ae_1 = fig_FragColor;
c _tmp_return = c(ae_1);
_fs2p_location0 = _tmp_return.fig_FragColor;
return;
}
""";
  static final String MASK_KNOCKOUT_SHADOW_TILE_VERTEX = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
vec4 quad;
};
struct c {
vec2 d;
vec4 e;
};
uniform UniformBlock fgU;
vec2 h = vec2(0.0);
vec2 d = vec2(0.0);
vec4 e = vec4(0.0);
layout(location = 0) in vec2 _p2vs_location0;
smooth out vec2 _vs2fs_location0;
void i() {
vec4 j = fgU.quad;
vec4 k = fgU.quad;
vec2 l = h;
d = mix(j.xy, k.zw, l);
vec2 m = d;
vec2 n = ((m * 2.0) - vec2(1.0));
e = vec4(n.x, n.y, 0.0, 1.0);
vec4 o = e;
e.y = (o.y * -1.0);
return;
}
void main() {
vec2 p = _p2vs_location0;
h = p;
i();
vec2 q = d;
vec4 m_1 = e;
c _tmp_return = c(q, m_1);
_vs2fs_location0 = _tmp_return.d;
gl_Position = _tmp_return.e;
gl_Position.y = -gl_Position.y;
return;
}
""";
  static final String MASK_KNOCKOUT_SHADOW_TILE_FRAGMENT = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
vec4 quad;
};
struct c {
vec4 fig_FragColor;
};
uniform highp sampler2D fgTex0;
uniform highp sampler2D fgTex1;
vec2 h = vec2(0.0);
vec4 fig_FragColor = vec4(0.0);
smooth in vec2 _vs2fs_location0;
layout(location = 0) out vec4 _fs2p_location0;
void i() {
vec2 j = h;
vec4 k = texture(fgTex0, vec2(j));
vec2 l = h;
vec4 m = texture(fgTex1, vec2(l));
fig_FragColor = (k * ((m.w == 0.0) ? 1.0 : 0.0));
return;
}
void main() {
vec2 n = _vs2fs_location0;
h = n;
i();
vec4 o = fig_FragColor;
c _tmp_return = c(o);
_fs2p_location0 = _tmp_return.fig_FragColor;
return;
}
""";
  static final String BLEND_TILE_SIMPLE_VERTEX = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
vec4 quad;
float alpha;
float dummyPadding0_;
float dummyPadding1_;
float dummyPadding2_;
};
struct c {
vec2 d;
vec4 e;
};
uniform UniformBlock fgU;
vec2 h = vec2(0.0);
vec2 d = vec2(0.0);
vec4 e = vec4(0.0);
layout(location = 0) in vec2 _p2vs_location0;
smooth out vec2 _vs2fs_location0;
void i() {
vec4 j = fgU.quad;
vec4 k = fgU.quad;
vec2 l = h;
d = mix(j.xy, k.zw, l);
vec2 m = d;
vec2 n = ((m * 2.0) - vec2(1.0));
e = vec4(n.x, n.y, 0.0, 1.0);
vec4 o = e;
e.y = (o.y * -1.0);
return;
}
void main() {
vec2 p = _p2vs_location0;
h = p;
i();
vec2 q = d;
vec4 m_1 = e;
c _tmp_return = c(q, m_1);
_vs2fs_location0 = _tmp_return.d;
gl_Position = _tmp_return.e;
gl_Position.y = -gl_Position.y;
return;
}
""";
  static final String BLEND_TILE_SIMPLE_FRAGMENT = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
vec4 quad;
float alpha;
float dummyPadding0_;
float dummyPadding1_;
float dummyPadding2_;
};
struct c {
vec4 fig_FragColor;
};
uniform UniformBlock fgU;
uniform highp sampler2D fgTex0;
vec2 f = vec2(0.0);
vec4 fig_FragColor = vec4(0.0);
smooth in vec2 _vs2fs_location0;
layout(location = 0) out vec4 _fs2p_location0;
void h() {
vec2 i = f;
vec4 j = texture(fgTex0, vec2(i));
float k = fgU.alpha;
fig_FragColor = (j * k);
return;
}
void main() {
vec2 l = _vs2fs_location0;
f = l;
h();
vec4 m = fig_FragColor;
c _tmp_return = c(m);
_fs2p_location0 = _tmp_return.fig_FragColor;
return;
}
""";
  static final String BLEND_TILE_CUSTOM_VERTEX = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
vec4 quad;
int type;
float alpha;
float dummyPadding0_;
float dummyPadding1_;
};
struct c {
vec2 d;
vec4 e;
};
uniform UniformBlock fgU;
vec2 h = vec2(0.0);
vec2 d = vec2(0.0);
vec4 e = vec4(0.0);
layout(location = 0) in vec2 _p2vs_location0;
smooth out vec2 _vs2fs_location0;
void i() {
vec4 j = fgU.quad;
vec4 k = fgU.quad;
vec2 l = h;
d = mix(j.xy, k.zw, l);
vec2 m = d;
vec2 n = ((m * 2.0) - vec2(1.0));
e = vec4(n.x, n.y, 0.0, 1.0);
vec4 o = e;
e.y = (o.y * -1.0);
return;
}
void main() {
vec2 p = _p2vs_location0;
h = p;
i();
vec2 q = d;
vec4 m_1 = e;
c _tmp_return = c(q, m_1);
_vs2fs_location0 = _tmp_return.d;
gl_Position = _tmp_return.e;
gl_Position.y = -gl_Position.y;
return;
}
""";
  static final String BLEND_TILE_CUSTOM_FRAGMENT = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
vec4 quad;
int type;
float alpha;
float dummyPadding0_;
float dummyPadding1_;
};
struct c {
vec4 fig_FragColor;
};
const float d = 0.003922;
uniform UniformBlock fgU;
uniform highp sampler2D fgTex0;
uniform highp sampler2D fgTex1;
vec2 i = vec2(0.0);
vec4 fig_FragColor = vec4(0.0);
smooth in vec2 _vs2fs_location0;
layout(location = 0) out vec4 _fs2p_location0;
float j(vec3 k) {
vec3 l = vec3(0.0);
l = k;
vec3 m = l;
vec3 n = l;
vec3 o = l;
return min(min(m.x, n.y), o.z);
}
float p(vec3 q) {
vec3 s = vec3(0.0);
s = q;
vec3 m_1 = s;
vec3 n_1 = s;
vec3 o_1 = s;
return max(max(m_1.x, n_1.y), o_1.z);
}
float t(vec3 u) {
vec3 v = vec3(0.0);
v = u;
vec3 m_2 = v;
float _e3 = p(m_2);
vec3 n_2 = v;
float _e5 = j(n_2);
return (_e3 - _e5);
}
float ae(vec3 af) {
vec3 ah = vec3(0.0);
ah = af;
vec3 m_3 = ah;
return dot(m_3, vec3(0.3, 0.59, 0.11));
}
vec3 ai(vec3 aj, vec3 ak) {
vec3 al = vec3(0.0);
vec3 am = vec3(0.0);
float an = 0.0;
vec3 ao = vec3(0.0);
float ap = 0.0;
float aq = 0.0;
al = aj;
am = ak;
vec3 n_3 = al;
al = clamp(n_3, vec3(0.0), vec3(1.0));
vec3 at = am;
am = clamp(at, vec3(0.0), vec3(1.0));
vec3 au = am;
float _e21 = ae(au);
an = _e21;
vec3 aw = al;
float ax = an;
vec3 ay = al;
float _e25 = ae(ay);
ao = (aw + vec3((ax - _e25)));
vec3 bc = ao;
float _e30 = j(bc);
ap = _e30;
vec3 be = ao;
float _e32 = p(be);
aq = _e32;
float bh = ap;
if ((bh < 0.0)) {
{
float bi = an;
vec3 bj = ao;
float bk = an;
float bl = an;
float bm = ap;
ao = mix(vec3(bi), bj, vec3((bk / (bl - bm))));
}
} else {
float bn = aq;
if ((bn > 1.0)) {
{
float bo = an;
vec3 bp = ao;
float bq = an;
float bs = aq;
float bt = an;
ao = mix(vec3(bo), bp, vec3(((1.0 - bq) / (bs - bt))));
}
}
}
vec3 bu = ao;
return bu;
}
vec3 bv(vec3 bw, vec3 bx, vec3 by) {
vec3 bz = vec3(0.0);
vec3 ca = vec3(0.0);
vec3 cb = vec3(0.0);
float cc = 0.0;
vec3 cd = vec3(0.0);
float ce = 0.0;
float cf = 0.0;
bz = bw;
ca = bx;
cb = by;
vec3 cg = bz;
float _e13 = t(cg);
cc = _e13;
float ch = cc;
if ((ch > 0.0)) {
{
vec3 ci = bz;
float _e18 = j(ci);
ce = _e18;
vec3 cj = ca;
float _e20 = t(cj);
cf = _e20;
vec3 ay_1 = bz;
float az = ce;
float ck = cf;
float bc_1 = cc;
cd = (((ay_1 - vec3(az)) * ck) / vec3(bc_1));
}
}
vec3 be_1 = cd;
vec3 bf = cb;
vec3 _e32 = ai(be_1, bf);
return _e32;
}
vec4 cm(vec4 cn, vec4 co, int cp) {
vec4 cq = vec4(0.0);
vec4 cr = vec4(0.0);
int cs = 0;
int ct = 2;
int cu = 3;
int cv = 4;
int cw = 5;
int cx = 6;
int cy = 7;
int cz = 8;
int da = 9;
int db = 10;
int dc = 11;
int dd = 12;
int de = 13;
int df = 14;
int dg = 15;
int dh = 16;
int di = 17;
int dj = 18;
float dk = 0.0;
float dl = 0.0;
vec3 dm = vec3(0.0);
float dn = 1e-6;
vec3 dp = vec3(0.0);
vec3 dq = vec3(0.0);
vec3 dr = vec3(0.0);
vec3 ds = vec3(0.0);
vec3 dt = vec3(0.0);
vec3 du = vec3(0.0);
vec3 dv = vec3(0.0);
vec3 dw = vec3(0.0);
vec3 dx = vec3(0.0);
vec3 dy = vec3(0.0);
vec3 dz = vec3(0.0);
vec3 ea = vec3(0.0);
vec3 eb = vec3(0.0);
cq = cn;
cr = co;
cs = cp;
vec4 bl_1 = cq;
dk = bl_1.w;
vec4 ec = cr;
dl = ec.w;
vec4 bn_1 = cr;
dm = bn_1.xyz;
float bo_1 = dk;
if ((bo_1 == 0.0)) {
{
vec3 ed = dm;
float bq_1 = dl;
return vec4(ed.x, ed.y, ed.z, bq_1);
}
}
vec4 ee = cq;
dp = ee.xyz;
vec3 ef = dp;
float eg = dl;
vec3 eh = dm;
float ei = dk;
dq = ((ef * (1.0 - eg)) + (eh * (1.0 - ei)));
int ej = cs;
int ek = ct;
if ((ej == ek)) {
{
vec3 el = dq;
vec3 em = dp;
float en = dl;
vec3 eo = dm;
float ep = dk;
dq = (el + min((em * en), (eo * ep)));
}
} else {
int eq = cs;
int er = cu;
if ((eq == er)) {
{
vec3 es = dq;
vec3 et = dp;
vec3 eu = dm;
dq = (es + (et * eu));
}
} else {
int ev = cs;
int ew = cv;
if ((ev == ew)) {
{
vec3 ex = dp;
vec3 ey = dm;
float ez = dk;
float fa = dl;
dq = max(vec3(0.0), ((ex + ey) - vec3((ez * fa))));
}
} else {
int fb = cs;
int fc = cw;
if ((fb == fc)) {
{
vec3 fd = dp;
float fe = dl;
dr = max((fd * fe), vec3(0.003922));
float ff = dl;
vec3 fg = dm;
float fh = dk;
float fi = dl;
vec3 fj = dm;
ds = (((vec3(ff) - fg) * fh) * step(vec3(0.003922), (vec3(fi) - fj)));
vec3 fk = dq;
float fl = dk;
float fm = dl;
vec3 fo = ds;
vec3 fp = dr;
dq = (fk + ((fl * fm) * (vec3(1.0) - min(vec3(1.0), (fo / fp)))));
}
} else {
int fq = cs;
int fr = cx;
if ((fq == fr)) {
{
vec3 fs = dq;
vec3 ft = dp;
float fu = dl;
vec3 fv = dm;
float fw = dk;
dq = (fs + max((ft * fu), (fv * fw)));
}
} else {
int fx = cs;
int fy = cy;
if ((fx == fy)) {
{
vec3 fz = dp;
vec3 gc = dm;
vec3 gd = dp;
vec3 ge = dm;
dq = ((fz + gc) - (gd * ge));
}
} else {
int gf = cs;
int gh = cz;
if ((gf == gh)) {
{
vec3 gi = dp;
vec3 gj = dm;
dq = min(vec3(1.0), (gi + gj));
}
} else {
int gk = cs;
int gl = da;
if ((gk == gl)) {
{
float gm = dl;
float gn = dk;
vec3 go = dp;
dt = max((gm * (vec3(gn) - go)), vec3(0.003922));
vec3 gp = dm;
float gq = dk;
vec3 gs = dm;
du = ((gp * gq) * step(vec3(0.003922), gs));
vec3 gt = dq;
float gu = dk;
float gv = dl;
vec3 gw = du;
vec3 gx = dt;
dq = (gt + ((gu * gv) * min(vec3(1.0), (gw / gx))));
}
} else {
int gy = cs;
int gz = db;
if ((gy == gz)) {
{
vec3 ha = dq;
float hb = dk;
float hc = dl;
float hd = dl;
vec3 he = dm;
float hf = dk;
vec3 hg = dp;
vec3 hh = dp;
vec3 hi = dm;
vec3 hj = dm;
float hk = dl;
dq = (ha + mix((vec3((hb * hc)) - ((2.0 * (vec3(hd) - he)) * (vec3(hf) - hg))), ((2.0 * hh) * hi), mix(vec3(0.0), vec3(1.0), lessThanEqual((2.0 * hj), vec3(hk)))));
}
} else {
int hl = cs;
int hm = dd;
if ((hl == hm)) {
{
vec3 hn = dq;
vec3 ho = dp;
vec3 hp = dm;
float hq = dk;
float hr = dl;
float hs = dl;
vec3 ht = dm;
float hu = dk;
vec3 hv = dp;
vec3 hw = dp;
float hx = dk;
dq = (hn + mix(((2.0 * ho) * hp), (vec3((hq * hr)) - ((2.0 * (vec3(hs) - ht)) * (vec3(hu) - hv))), mix(vec3(0.0), vec3(1.0), greaterThan((2.0 * hw), vec3(hx)))));
}
} else {
int hy = cs;
int hz = de;
if ((hy == hz)) {
{
vec3 ia = dq;
vec3 ib = dm;
float ic = dk;
vec3 ie = dp;
float ig = dl;
dq = (ia + abs(((ib * ic) - (ie * ig))));
}
} else {
int ih = cs;
int ii = df;
if ((ih == ii)) {
{
vec3 ij = dq;
vec3 ik = dp;
float il = dl;
vec3 im = dm;
float io = dk;
vec3 ip = dp;
vec3 iq = dm;
dq = (ij + (((ik * il) + (im * io)) - ((2.0 * ip) * iq)));
}
} else {
{
vec3 ir = dp;
dw = ir;
vec3 is = dm;
dx = is;
float it = dk;
if ((it > 0.0)) {
vec3 iu = dw;
float iv = dk;
dw = (iu / vec3(iv));
}
float iw = dl;
if ((iw > 0.0)) {
vec3 ix = dx;
float iy = dl;
dx = (ix / vec3(iy));
}
int iz = cs;
int ja = dc;
if ((iz == ja)) {
{
vec3 jb = dx;
dy = (vec3(1.0) - jb);
vec3 jc = dx;
vec3 jd = dx;
dz = ((((16.0 * jc) - vec3(12.0)) * jd) + vec3(3.0));
vec3 je = dx;
float jf = dn;
ea = (inversesqrt((je + vec3(jf))) - vec3(1.0));
vec3 jg = dz;
vec3 jh = ea;
vec3 ji = dx;
eb = mix(jg, jh, mix(vec3(0.0), vec3(1.0), greaterThan(ji, vec3(0.25))));
vec3 jj = eb;
vec3 jk = dy;
vec3 jl = dw;
eb = mix(jj, jk, mix(vec3(0.0), vec3(1.0), greaterThan(jl, vec3(0.5))));
vec3 jm = dx;
vec3 jn = eb;
vec3 jo = dw;
dv = (jm * (vec3(1.0) + (jn * ((2.0 * jo) - vec3(1.0)))));
}
} else {
int jp = cs;
int jq = dg;
if ((jp == jq)) {
{
vec3 jr = dw;
vec3 js = dx;
vec3 jt = dx;
vec3 _e415 = bv(jr, js, jt);
dv = _e415;
}
} else {
int jv = cs;
int jw = dh;
if ((jv == jw)) {
{
vec3 jx = dx;
vec3 jy = dw;
vec3 jz = dx;
vec3 _e422 = bv(jx, jy, jz);
dv = _e422;
}
} else {
int kb = cs;
int kc = di;
if ((kb == kc)) {
{
vec3 kd = dw;
vec3 ke = dx;
vec3 _e428 = ai(kd, ke);
dv = _e428;
}
} else {
int kg = cs;
int kh = dj;
if ((kg == kh)) {
{
vec3 ki = dx;
vec3 kj = dw;
vec3 _e434 = ai(ki, kj);
dv = _e434;
}
}
}
}
}
}
vec3 kl = dq;
float km = dk;
float kn = dl;
vec3 ko = dv;
dq = (kl + ((km * kn) * ko));
}
}
}
}
}
}
}
}
}
}
}
}
}
vec3 kp = dq;
float kq = dk;
float kr = dl;
float ks = dk;
float kt = dl;
return vec4(kp.x, kp.y, kp.z, ((kq + kr) - (ks * kt)));
}
void ku() {
vec4 kv = vec4(0.0);
vec4 kw = vec4(0.0);
vec2 cg_1 = i;
vec4 o_2 = texture(fgTex0, vec2(cg_1));
float kx = fgU.alpha;
kv = (o_2 * kx);
vec2 ky = i;
vec4 ch_1 = texture(fgTex1, vec2(ky));
kw = ch_1;
vec4 kz = kv;
vec4 ci_1 = kw;
int au_1 = fgU.type;
vec4 _e21 = cm(kz, ci_1, au_1);
fig_FragColor = _e21;
return;
}
void main() {
vec2 la = _vs2fs_location0;
i = la;
ku();
vec4 au_2 = fig_FragColor;
c _tmp_return = c(au_2);
_fs2p_location0 = _tmp_return.fig_FragColor;
return;
}
""";
  static final String GLASS_VERTEX = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
mat3x3 nodeToTileSpace;
mat3x3 tileToNodeSpace;
vec4 quad;
vec4 cornerRadii;
vec4 cornerSmoothings;
vec4 tintColor;
vec4 directCompositeBackgroundColor;
vec2 nodeSpaceCenterPoint;
float maskTextureSize;
int hasUniformCorners;
float tileExpansionScale;
float splay;
float frameRotation;
float refractionIntensity;
float refractionDistance;
float lightIntensity;
float lightAngle;
float bevelSize;
float chromaticAberration;
int directComposite;
int textureMaskDirectComposite;
float dummyPadding0_;
};
struct c {
vec2 d;
vec4 e;
};
uniform UniformBlock fgU;
vec2 h = vec2(0.0);
vec2 d = vec2(0.0);
vec4 e = vec4(0.0);
layout(location = 0) in vec2 _p2vs_location0;
smooth out vec2 _vs2fs_location0;
void i() {
vec4 j = fgU.quad;
vec4 k = fgU.quad;
vec2 l = h;
d = mix(j.xy, k.zw, l);
vec2 m = d;
vec2 n = ((m * 2.0) - vec2(1.0));
e = vec4(n.x, n.y, 0.0, 1.0);
vec4 o = e;
e.y = (o.y * -1.0);
return;
}
void main() {
vec2 p = _p2vs_location0;
h = p;
i();
vec2 q = d;
vec4 m_1 = e;
c _tmp_return = c(q, m_1);
_vs2fs_location0 = _tmp_return.d;
gl_Position = _tmp_return.e;
gl_Position.y = -gl_Position.y;
return;
}
""";
  static final String GLASS_FRAGMENT = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
mat3x3 nodeToTileSpace;
mat3x3 tileToNodeSpace;
vec4 quad;
vec4 cornerRadii;
vec4 cornerSmoothings;
vec4 tintColor;
vec4 directCompositeBackgroundColor;
vec2 nodeSpaceCenterPoint;
float maskTextureSize;
int hasUniformCorners;
float tileExpansionScale;
float splay;
float frameRotation;
float refractionIntensity;
float refractionDistance;
float lightIntensity;
float lightAngle;
float bevelSize;
float chromaticAberration;
int directComposite;
int textureMaskDirectComposite;
float dummyPadding0_;
};
struct c {
vec4 fig_FragColor;
};
const int d = 2;
const int e = 3;
const float f = 1.0;
const float h = 1.5707964;
const float i = 0.35;
const float j = 0.6;
const float k = 0.2;
const float l = 3.5;
const float m = 0.2;
const float n = 0.05;
const int o = 8;
uniform UniformBlock fgU;
uniform highp sampler2D fgTex0;
uniform highp sampler2D fgTex1;
vec2 t = vec2(0.0);
vec4 fig_FragColor = vec4(0.0);
smooth in vec2 _vs2fs_location0;
layout(location = 0) out vec4 _fs2p_location0;
vec2 u(vec2 v) {
vec2 ac = vec2(0.0);
float ad = 0.0;
vec2 ae = vec2(0.0);
ac = v;
vec2 af = ac;
vec2 ah = ac;
ad = dot(af, ah);
float ai = ad;
if ((ai > 1e-10)) {
vec2 aj = ac;
float ak = ad;
ae = (aj / vec2(sqrt(ak)));
} else {
ae = vec2(0.0, 0.0);
}
vec2 al = ae;
return al;
}
float am(vec2 an, vec2 ao) {
vec2 ap = vec2(0.0);
vec2 aq = vec2(0.0);
vec2 at = vec2(0.0);
ap = an;
aq = ao;
vec2 au = ap;
vec2 ai_1 = aq;
at = (abs(au) - ai_1);
vec2 aj_1 = at;
vec2 av = at;
vec2 aw = at;
return (length(max(aj_1, vec2(0.0))) + min(max(av.x, aw.y), 0.0));
}
float ax(vec2 ay, vec2 az, float bc) {
vec2 bd = vec2(0.0);
vec2 be = vec2(0.0);
float bf = 0.0;
float bh = 0.0;
bd = ay;
be = az;
bf = bc;
float ai_2 = bf;
vec2 bi = be;
vec2 aj_2 = be;
bh = min(ai_2, min(bi.x, aj_2.y));
vec2 av_1 = bd;
vec2 bj = be;
float aw_1 = bh;
float _e19 = am(av_1, (bj - vec2(aw_1)));
float bl = bh;
return (_e19 - bl);
}
float bm(vec2 bn, vec2 bo, vec4 bp) {
vec2 bq = vec2(0.0);
vec2 bs = vec2(0.0);
vec4 bt = vec4(0.0);
float bu = -9999999.0;
vec2 size = vec2(0.0);
bq = bn;
bs = bo;
bt = bp;
vec2 aj_3 = bs;
size = (aj_3 * 2.0);
float bv = bu;
vec2 av_2 = bq;
vec2 bk = bs;
vec2 bw = size;
vec4 bx = bt;
float _e23 = ax(((av_2 * vec2(1.0, 1.0)) + bk), bw, bx.x);
bu = max(bv, _e23);
float bz = bu;
vec2 ca = bq;
vec2 cb = bs;
vec2 cc = size;
vec4 cd = bt;
float _e36 = ax(((ca * vec2(-1.0, 1.0)) + cb), cc, cd.y);
bu = max(bz, _e36);
float cf = bu;
vec2 cg = bq;
vec2 ch = bs;
vec2 ci = size;
vec4 cj = bt;
float _e49 = ax(((cg * vec2(-1.0, -1.0)) + ch), ci, cj.z);
bu = max(cf, _e49);
float cl = bu;
vec2 cm = bq;
vec2 cn = bs;
vec2 co = size;
vec4 cp = bt;
float _e62 = ax(((cm * vec2(1.0, -1.0)) + cn), co, cp.w);
bu = max(cl, _e62);
float cr = bu;
return cr;
}
mat2x2 cs(float ct) {
float cu = 0.0;
float cv = 0.0;
float cw = 0.0;
cu = ct;
float af_1 = cu;
cv = cos(af_1);
float cx = cu;
cw = sin(cx);
float cy = cv;
float aj_4 = cw;
float cz = cw;
float da = cv;
return mat2x2(vec2(cy, -(aj_4)), vec2(cz, da));
}
int db(float a, float b, float dc, inout vec3 dd) {
float de = 0.0;
float df = 0.0;
float dg = 0.0;
float dh = 0.0;
float di = 0.0;
float dj = 0.0;
float dk = 0.0;
float dl = 0.0;
float z = 0.0;
float dm = 0.0;
float dn = 0.0;
float dp = 0.0;
float dq = 0.0;
float dr = 0.0;
float ds = 0.0;
float dt = 0.0;
float du = 0.0;
vec3 dv = vec3(0.0);
vec3 dw = vec3(0.0);
de = a;
df = b;
dg = dc;
float ak_1 = df;
float cz_1 = de;
float da_1 = de;
dh = (ak_1 - ((cz_1 * da_1) / 3.0));
float al_1 = de;
float bl_1 = de;
float bx_1 = de;
float dx = df;
float dy = dg;
di = (((al_1 * (((2.0 * bl_1) * bx_1) - (9.0 * dx))) / 27.0) + dy);
float dz = dh;
float cc_1 = dh;
float ea = dh;
dj = ((dz * cc_1) * ea);
float cf_1 = di;
float cg_1 = di;
float eb = dj;
dk = ((cf_1 * cg_1) + ((4.0 * eb) / 27.0));
float ci_1 = de;
dl = (-(ci_1) / 3.0);
float cl_1 = dk;
if ((cl_1 >= 0.0)) {
{
float ec = dk;
z = sqrt(ec);
float ed = di;
float ee = z;
dm = ((-(ed) + ee) / 2.0);
float ef = di;
float eg = z;
dn = ((-(ef) - eg) / 2.0);
float eh = dm;
float ei = dm;
dm = (sign(eh) * pow(abs(ei), 0.33333334));
float ej = dn;
float ek = dn;
dn = (sign(ej) * pow(abs(ek), 0.33333334));
float el = dl;
float em = dm;
float en = dn;
dd.x = ((el + em) + en);
float eo = dd.x;
float ep = de;
float eq = dd.x;
float er = df;
float es = dd.x;
float et = dg;
dp = (((((eo + ep) * eq) + er) * es) + et);
float eu = dd.x;
float ev = de;
float ew = dd.x;
float ex = df;
dq = ((((3.0 * eu) + (2.0 * ev)) * ew) + ex);
float ey = dd.x;
float ez = dp;
float fa = dq;
dd.x = (ey - (ez / fa));
return 1;
}
}
float fb = dh;
dr = sqrt((-(fb) / 3.0));
float fc = dj;
float fd = di;
ds = (acos(((-(sqrt((-27.0 / fc))) * fd) / 2.0)) / 3.0);
float fe = ds;
dt = cos(fe);
float ff = ds;
du = (sin(ff) * 1.7320508);
float fg = dl;
float fh = dr;
float fi = dt;
float fj = dt;
dd.x = (fg + (fh * (fi + fj)));
float fk = dl;
float fl = dr;
float fm = du;
float fo = dt;
dd.y = (fk - (fl * (fm + fo)));
float fp = dl;
float fq = dr;
float fr = du;
float fs = dt;
dd.z = (fp + (fq * (fr - fs)));
vec3 ft = dd;
float fu = de;
vec3 fv = dd;
float fw = df;
vec3 fx = dd;
float fy = dg;
dv = (((((ft + vec3(fu)) * fv) + vec3(fw)) * fx) + vec3(fy));
vec3 fz = dd;
float gc = de;
vec3 gd = dd;
float ge = df;
dw = ((((3.0 * fz) + vec3((2.0 * gc))) * gd) + vec3(ge));
vec3 gf = dd;
vec3 gh = dv;
vec3 gi = dw;
dd = (gf - (gh / gi));
return 3;
}
float gj(vec2 gk, vec2 gl, vec2 gm, vec2 gn, vec2 go) {
vec2 gp = vec2(0.0);
vec2 gq = vec2(0.0);
vec2 gs = vec2(0.0);
vec2 gt = vec2(0.0);
vec2 gu = vec2(0.0);
float gv = 0.0;
float gw = 0.0;
float gx = 0.0;
float gy = 0.0;
vec3 gz = vec3(0.0);
int ha = 0;
int hb = 0;
int hc = 0;
float hd = 0.0;
float he = 0.0;
vec2 hf = vec2(0.0);
vec2 hg = vec2(0.0);
vec2 hh = vec2(0.0);
vec2 hi = vec2(0.0);
bool local = false;
bool local_1 = false;
bool local_2 = false;
bool local_3 = false;
bool local_4 = false;
bool local_5 = false;
bool local_6 = false;
gp = gk;
gq = gl;
gs = gm;
gt = gn;
gu = go;
vec2 bv_1 = gq;
vec2 hj = gs;
vec2 bx_2 = gt;
vec2 bz_1 = gu;
gv = (((-(bv_1.y) + (3.0 * hj.y)) - (3.0 * bx_2.y)) + bz_1.y);
vec2 dy_1 = gq;
vec2 cc_2 = gs;
vec2 cf_2 = gt;
gw = (((3.0 * dy_1.y) - (6.0 * cc_2.y)) + (3.0 * cf_2.y));
vec2 hk = gq;
vec2 cj_1 = gs;
gx = ((-3.0 * hk.y) + (3.0 * cj_1.y));
vec2 cm_1 = gq;
vec2 ec_1 = gp;
gy = (cm_1.y - ec_1.y);
float ee_1 = gw;
float co_1 = gv;
float hl = gx;
float cq = gv;
float cr_1 = gy;
float eg_1 = gv;
int _e79 = db((ee_1 / co_1), (hl / cq), (cr_1 / eg_1), gz);
ha = _e79;
bool loop_init = true;
while(true) {
if (!loop_init) {
int ej_1 = hc;
hc = (ej_1 + 1);
}
loop_init = false;
int hn = hc;
if (!((hn < 3))) {
break;
}
{
int ho = hc;
int hp = ha;
if ((ho < hp)) {
{
int hq = hc;
float hr = gz[hq];
int el_1 = hc;
float hs = gz[el_1];
if ((hr >= 0.0)) {
local = (hs <= 1.0);
} else {
local = false;
}
bool _e100 = local;
if (_e100) {
{
int ht = hc;
float ep_1 = gz[ht];
hd = ep_1;
vec2 hu = gq;
vec2 er_1 = gs;
vec2 hv = gt;
vec2 hw = gu;
float eu_1 = hd;
vec2 ev_1 = gq;
vec2 hx = gs;
vec2 hy = gt;
float ey_1 = hd;
vec2 hz = gq;
vec2 ia = gs;
float ib = hd;
vec2 ic = gq;
he = (((((((((-(hu.x) + (3.0 * er_1.x)) - (3.0 * hv.x)) + hw.x) * eu_1) + (((3.0 * ev_1.x) - (6.0 * hx.x)) + (3.0 * hy.x))) * ey_1) + ((-3.0 * hz.x) + (3.0 * ia.x))) * ib) + ic.x);
float ie = he;
vec2 ig = gp;
if ((ie < ig.x)) {
{
int ih = hb;
hb = (ih + 1);
}
}
}
}
}
}
}
}
vec2 fe_1 = gq;
vec2 ii = gs;
hf = (fe_1.xy - ii.xy);
vec2 ij = gt;
vec2 ik = gu;
hg = (ij.xy - ik.xy);
vec2 fi_1 = hf;
vec2 il = hf;
hh = vec2(fi_1.y, -(il.x));
vec2 fk_1 = hg;
vec2 fm_1 = hg;
hi = vec2(fk_1.y, -(fm_1.x));
vec2 im = gq;
vec2 fp_1 = gs;
if ((im.y < fp_1.y)) {
{
vec2 fs_1 = gp;
vec2 io = gq;
vec2 fu_1 = gp;
vec2 ip = gq;
vec2 iq = hh;
if ((fs_1.y <= io.y)) {
local_1 = (dot((fu_1 - ip.xy), iq) < 0.0);
} else {
local_1 = false;
}
bool _e207 = local_1;
if (_e207) {
{
int ir = hb;
hb = (ir + 1);
}
}
}
} else {
{
vec2 is = gp;
vec2 it = gq;
vec2 gc_1 = gp;
vec2 iu = gq;
vec2 gd_1 = hh;
if (!((is.y <= it.y))) {
local_2 = !((dot((gc_1 - iu.xy), gd_1) < 0.0));
} else {
local_2 = false;
}
bool _e229 = local_2;
if (_e229) {
{
int gf_1 = hb;
hb = (gf_1 + 1);
}
}
}
}
vec2 iv = gt;
vec2 iw = gu;
if ((iv.y < iw.y)) {
{
vec2 ix = gp;
vec2 iy = gu;
vec2 iz = gp;
vec2 ja = gu;
vec2 jb = hi;
if (!((ix.y <= iy.y))) {
local_3 = (dot((iz - ja.xy), jb) < 0.0);
} else {
local_3 = false;
}
bool _e255 = local_3;
if (_e255) {
{
int jc = hb;
hb = (jc + 1);
}
}
}
} else {
{
vec2 jd = gp;
vec2 je = gu;
vec2 jf = gp;
vec2 jg = gu;
vec2 jh = hi;
if ((jd.y <= je.y)) {
local_4 = !((dot((jf - jg.xy), jh) < 0.0));
} else {
local_4 = false;
}
bool _e276 = local_4;
if (_e276) {
{
int ji = hb;
hb = (ji + 1);
}
}
}
}
int jj = hb;
int jk = hb;
int jl = hb;
if (!((jj == 0))) {
local_5 = (jk == 2);
} else {
local_5 = true;
}
bool _e291 = local_5;
if (!(_e291)) {
local_6 = (jl == 4);
} else {
local_6 = true;
}
bool _e298 = local_6;
if (_e298) {
{
return 1.0;
}
} else {
{
return -1.0;
}
}
}
float jm(float jn, vec2 jo, vec2 jp, vec2 jq, vec2 jr) {
float js = 0.0;
vec2 jt = vec2(0.0);
vec2 ju = vec2(0.0);
vec2 jv = vec2(0.0);
vec2 jw = vec2(0.0);
vec2 jx = vec2(0.0);
vec2 jy = vec2(0.0);
vec2 jz = vec2(0.0);
vec2 ka = vec2(0.0);
vec2 kb = vec2(0.0);
float kc = 0.0;
float kd = 0.0;
js = jn;
jt = jo;
ju = jp;
jv = jq;
jw = jr;
vec2 bv_2 = jv;
float av_3 = js;
vec2 bj_1 = jw;
jx = (bv_2 + (av_3 * bj_1));
vec2 bk_1 = ju;
float bl_2 = js;
vec2 bw_1 = jx;
jy = (bk_1 + (bl_2 * bw_1));
vec2 dx_1 = jx;
float bz_2 = js;
vec2 ca_1 = jw;
jz = (dx_1 + (bz_2 * ca_1));
vec2 dy_2 = jt;
float ke = js;
vec2 cb_1 = jy;
ka = (dy_2 + (ke * cb_1));
vec2 ea_1 = jy;
float ce = js;
vec2 kf = jz;
kb = (ea_1 + (ce * kf));
vec2 kg = kb;
vec2 eb_1 = kb;
kc = dot(kg, eb_1);
vec2 hk_1 = kb;
vec2 ch_1 = ka;
kd = dot(hk_1, ch_1);
float cj_2 = js;
float kh = kd;
float ki = kc;
return (cj_2 - ((f * kh) / ki));
}
float kj(vec2 kk, vec2 kl, vec2 km, vec2 kn, vec2 ko) {
vec2 kp = vec2(0.0);
vec2 kq = vec2(0.0);
vec2 kr = vec2(0.0);
vec2 ks = vec2(0.0);
vec2 kt = vec2(0.0);
vec2 ku = vec2(0.0);
vec2 kv = vec2(0.0);
vec2 kw = vec2(0.0);
vec2 kx = vec2(0.0);
float ky = 1e38;
float kz = 0.0;
float la = 0.0;
int lb = 0;
int lc = 0;
vec2 ld = vec2(0.0);
kp = kk;
kq = kl;
kr = km;
ks = kn;
kt = ko;
vec2 bv_3 = kq;
vec2 aw_2 = kr;
vec2 bl_3 = ks;
vec2 le = kt;
ku = (((-(bv_3) + (3.0 * aw_2)) - (3.0 * bl_3)) + le);
vec2 ca_2 = kq;
vec2 lf = kr;
vec2 dz_1 = ks;
kv = (((3.0 * ca_2) - (6.0 * lf)) + (3.0 * dz_1));
vec2 cf_3 = kq;
vec2 kg_1 = kr;
kw = ((-3.0 * cf_3) + (3.0 * kg_1));
vec2 hk_2 = kq;
vec2 ch_2 = kp;
kx = (hk_2 - ch_2);
bool loop_init_1 = true;
while(true) {
if (!loop_init_1) {
int ed_1 = lb;
lb = (ed_1 + 1);
}
loop_init_1 = false;
int ec_2 = lb;
if (!((ec_2 < e))) {
break;
}
{
float co_2 = kz;
la = co_2;
lc = 0;
bool loop_init_2 = true;
while(true) {
if (!loop_init_2) {
int eg_2 = lc;
lc = (eg_2 + 1);
}
loop_init_2 = false;
int cq_1 = lc;
if (!((cq_1 < d))) {
break;
}
{
float lg = la;
vec2 hm = kx;
vec2 eh_1 = kw;
vec2 lh = kv;
vec2 ei_1 = ku;
float _e71 = jm(lg, hm, eh_1, lh, ei_1);
la = _e71;
}
}
float lj = la;
la = clamp(lj, 0.0, 1.0);
vec2 lk = ku;
float ej_2 = la;
vec2 ek_1 = kv;
float hp_1 = la;
vec2 hq_1 = kw;
float hr_1 = la;
vec2 ll = kx;
ld = ((((((lk * ej_2) + ek_1) * hp_1) + hq_1) * hr_1) + ll);
float hs_1 = ky;
vec2 en_1 = ld;
vec2 lm = ld;
ky = min(hs_1, dot(en_1, lm));
float eo_1 = kz;
kz = (eo_1 + 0.5);
}
}
float ln = ky;
return ln;
}
float lo(vec2 lp, vec2 lq, vec2 lr, vec2 ls, vec2 lt) {
vec2 lu = vec2(0.0);
vec2 lv = vec2(0.0);
vec2 lw = vec2(0.0);
vec2 lx = vec2(0.0);
vec2 ly = vec2(0.0);
lu = lp;
lv = lq;
lw = lr;
lx = ls;
ly = lt;
vec2 bv_4 = lu;
vec2 av_4 = lv;
vec2 bj_2 = lw;
vec2 aw_3 = lx;
vec2 hj_1 = ly;
float _e15 = kj(bv_4, av_4, bj_2, aw_3, hj_1);
return sqrt(_e15);
}
float lz(vec2 ma, float mb, float mc) {
vec2 md = vec2(0.0);
float me = 0.0;
float mf = 0.0;
float mg = 3.1415927;
float mh = 0.0;
float mi = 1.4142135;
float mj = 0.0;
float mk = 0.0;
float ml = 0.0;
float mm = 0.0;
float mn = 0.0;
float mo = 0.0;
float mp = 0.0;
float mq = 0.0;
float mr = 0.0;
vec2 ms = vec2(0.0);
float mt = 0.0;
vec2 mu = vec2(0.0);
vec2 mv = vec2(0.0);
vec2 mw = vec2(0.0);
vec2 mx = vec2(0.0);
vec2 my = vec2(0.0);
float mz = 0.0;
float na = 0.0;
md = ma;
me = mb;
mf = mc;
float cz_2 = mg;
mh = (cz_2 * 0.5);
float al_2 = mh;
float bl_4 = mf;
mj = ((0.5 * al_2) * bl_4);
float le_1 = mh;
float dx_2 = mf;
mk = (le_1 * (1.0 - dx_2));
float lf_1 = mf;
float ke_1 = me;
ml = ((1.0 + lf_1) * ke_1);
float cc_3 = mj;
mm = tan(cc_3);
float ce_1 = mk;
float nb = me;
float eb_2 = mi;
mn = ((sin((ce_1 * 0.5)) * nb) * eb_2);
float hk_3 = me;
float ch_3 = mj;
float ck = mj;
mo = ((hk_3 * tan((ch_3 * 0.5))) * cos(ck));
float nc = mo;
float ec_3 = mm;
mp = (nc * ec_3);
float ed_2 = ml;
float cn_1 = mn;
float cp_1 = mm;
float cq_2 = mo;
mq = (((ed_2 - cn_1) - ((1.0 + cp_1) * cq_2)) / 3.0);
float hm_1 = mq;
mr = (2.0 * hm_1);
float ei_2 = mg;
mat2x2 _e86 = cs((ei_2 * -0.25));
vec2 ne = md;
md = (_e86 * ne);
vec2 nf = md;
md.x = -(abs(nf.x));
vec2 ng = md;
float nh = me;
ms = (ng + (vec2(0.0, 1.414213) * nh));
vec2 hs_2 = ms;
vec2 lm_1 = ms;
mt = atan(hs_2.x, lm_1.y);
float ep_2 = mg;
mat2x2 _e109 = cs((ep_2 * 0.25));
vec2 eq_1 = md;
md = (_e109 * eq_1);
float er_2 = ml;
mu = vec2(-(er_2), 0.0);
vec2 hv_1 = mu;
float et_1 = mr;
mv = (hv_1 + vec2(et_1, 0.0));
vec2 nj = mv;
float eu_2 = mq;
mw = (nj + vec2(eu_2, 0.0));
vec2 nk = mw;
float nl = mo;
float hx_1 = mp;
mx = (nk + vec2(nl, -(hx_1)));
vec2 hy_1 = md;
float nm = ml;
my = (hy_1 + vec2(nm));
vec2 ey_2 = my;
if ((ey_2.x < 0.0)) {
{
vec2 hz_1 = my;
float fb_1 = ml;
return (hz_1.y - fb_1);
}
} else {
float ia_1 = mt;
float nn = mk;
if ((abs(ia_1) < (nn * 0.5))) {
{
vec2 fc_1 = ms;
float no = me;
return (length(fc_1) - no);
}
}
}
vec2 fd_1 = md;
vec2 ie_1 = mu;
vec2 ig_1 = mv;
vec2 np = mw;
vec2 nq = mx;
float _e159 = lo(fd_1, ie_1, ig_1, np, nq);
mz = _e159;
vec2 nr = md;
vec2 fe_2 = mu;
vec2 ns = mv;
vec2 ii_1 = mw;
vec2 ff_1 = mx;
float _e165 = gj(nr, fe_2, ns, ii_1, ff_1);
na = -(_e165);
float nu = mz;
float ik_1 = na;
return (nu * ik_1);
}
float nv(vec2 nw, vec2 nx, float ny, float nz) {
vec2 oa = vec2(0.0);
vec2 ob = vec2(0.0);
float oc = 0.0;
float od = 0.0;
float oe = 0.0;
float og = 0.0;
float oh = 0.0;
float oi = 0.0;
float oj = 0.0;
vec2 ok = vec2(0.0);
oa = nw;
ob = nx;
oc = ny;
od = nz;
float cz_3 = oc;
if ((cz_3 <= 1e-6)) {
{
vec2 av_5 = oa;
vec2 bj_3 = ob;
float _e19 = am(av_5, bj_3);
return _e19;
}
}
vec2 hj_2 = ob;
vec2 bk_2 = ob;
oe = min(hj_2.x, bk_2.y);
float le_2 = oc;
float dx_3 = od;
og = (le_2 * (1.0 + dx_3));
float lf_2 = og;
float dy_3 = oe;
float dz_2 = oc;
oh = (max(0.0, (lf_2 - dy_3)) / dz_2);
float ce_2 = od;
float kf_1 = oh;
oi = max(0.0, (ce_2 - kf_1));
float kg_2 = oe;
float eb_3 = oc;
oj = min(kg_2, eb_3);
float hk_4 = oi;
if ((hk_4 <= 1e-6)) {
{
vec2 ci_2 = oa;
vec2 cj_3 = ob;
float kh_1 = oj;
float _e51 = ax(ci_2, cj_3, kh_1);
return _e51;
}
}
vec2 ki_1 = oa;
vec2 cm_2 = ob;
ok = (abs(ki_1) - cm_2);
vec2 ol = ok;
float om = oj;
float ed_3 = oi;
float _e59 = lz(ol, om, ed_3);
return _e59;
}
float on(vec2 oo, vec2 op, vec4 oq, vec4 or) {
vec2 os = vec2(0.0);
vec2 ot = vec2(0.0);
vec4 ou = vec4(0.0);
vec4 ov = vec4(0.0);
float ow = 0.0;
vec2 ox = vec2(0.0);
os = oo;
ot = op;
ou = oq;
ov = or;
vec2 cz_4 = os;
vec2 da_2 = ot;
float _e12 = am(cz_4, da_2);
ow = _e12;
vec2 bj_4 = ot;
ox = (bj_4 * 2.0);
float bk_3 = ow;
vec2 bl_5 = os;
vec2 dx_4 = ot;
vec2 ca_3 = ox;
vec4 oy = ou;
vec4 lf_3 = ov;
float _e29 = nv(((bl_5 * vec2(1.0, 1.0)) + dx_4), ca_3, oy.x, lf_3.x);
ow = max(bk_3, _e29);
float dz_3 = ow;
vec2 cc_4 = os;
vec2 cg_2 = ot;
vec2 kg_3 = ox;
vec4 eb_4 = ou;
vec4 oz = ov;
float _e44 = nv(((cc_4 * vec2(-1.0, 1.0)) + cg_2), kg_3, eb_4.y, oz.y);
ow = max(dz_3, _e44);
float ci_3 = ow;
vec2 cj_4 = os;
vec2 ec_4 = ot;
vec2 om_1 = ox;
vec4 ed_4 = ou;
vec4 ee_2 = ov;
float _e59 = nv(((cj_4 * vec2(-1.0, -1.0)) + ec_4), om_1, ed_4.z, ee_2.z);
ow = max(ci_3, _e59);
float cq_3 = ow;
vec2 ef_1 = os;
vec2 hm_2 = ot;
vec2 lh_1 = ox;
vec4 ei_3 = ou;
vec4 lj_1 = ov;
float _e74 = nv(((ef_1 * vec2(1.0, -1.0)) + hm_2), lh_1, ei_3.w, lj_1.w);
ow = max(cq_3, _e74);
float lk_1 = ow;
return lk_1;
}
float pa(float pb, float pc, float pd) {
float pe = 0.0;
float pf = 0.0;
float pg = 0.0;
pe = pb;
pf = pc;
pg = pd;
float le_3 = pg;
float by = pe;
float ca_4 = pf;
float oy_1 = pe;
return clamp(((le_3 - by) / max(1e-5, (ca_4 - oy_1))), 0.0, 1.0);
}
vec2 ph(vec2 pi) {
vec2 pj = vec2(0.0);
vec2 pk = vec2(0.0);
vec2 pl = vec2(0.0);
pj = pi;
mat3x3 bk_4 = fgU.nodeToTileSpace;
vec2 bl_6 = pj;
pk = (bk_4 * vec3(bl_6.x, bl_6.y, 1.0)).xy;
vec2 oy_2 = pk;
float ke_2 = fgU.tileExpansionScale;
pl = (((oy_2 - vec2(0.5)) * ke_2) + vec2(0.5));
vec2 ce_3 = pl;
return ce_3;
}
vec2 pm(vec2 pn) {
vec2 po = vec2(0.0);
vec2 pp = vec2(0.0);
po = pn;
mat3x3 bk_5 = fgU.nodeToTileSpace;
vec2 bl_7 = po;
pp = (bk_5 * vec3(bl_7.x, bl_7.y, 1.0)).xy;
vec2 oy_3 = pp;
return oy_3;
}
vec4 pq(vec2 pr) {
vec2 ps = vec2(0.0);
vec2 pt = vec2(0.0);
ps = pr;
vec2 bk_6 = ps;
vec2 _e4 = ph(bk_6);
pt = _e4;
vec2 bx_3 = pt;
vec4 le_4 = texture(fgTex0, vec2(bx_3));
return le_4;
}
vec4 pu(vec2 pv, vec2 pw, float px) {
vec2 py = vec2(0.0);
vec2 pz = vec2(0.0);
float qa = 0.0;
vec4 qb = vec4(0.0, 0.0, 0.0, 0.0);
float qc = 0.14285715;
float qd = 0.0;
int qe = 0;
float qf = 0.0;
float qg = 0.0;
vec4 qh = vec4(0.0);
vec4 qi = vec4(0.0);
vec4 qj = vec4(0.0);
float qk = 0.0;
py = pv;
pz = pw;
qa = px;
bool loop_init_3 = true;
while(true) {
if (!loop_init_3) {
int kg_4 = qe;
qe = (kg_4 + 1);
}
loop_init_3 = false;
int cf_4 = qe;
if (!((cf_4 < o))) {
break;
}
{
int oz_1 = qe;
float ch_4 = qc;
qf = ((float(oz_1) * ch_4) - 0.5);
float ki_2 = qf;
qg = (1.0 - abs((ki_2 * 2.0)));
vec2 om_2 = py;
float ed_5 = qf;
float co_3 = qa;
vec2 hl_1 = pz;
vec4 _e49 = pq((om_2 + (((ed_5 + 0.5) * co_3) * hl_1)));
qh = _e49;
vec2 ql = py;
float qm = qf;
float lg_1 = qa;
vec2 eh_2 = pz;
vec4 _e57 = pq((ql + ((qm * lg_1) * eh_2)));
qi = _e57;
vec2 hn_1 = py;
float nd = qf;
float ej_3 = qa;
vec2 ek_2 = pz;
vec4 _e67 = pq((hn_1 + (((nd - 0.5) * ej_3) * ek_2)));
qj = _e67;
vec4 qn = qh;
vec4 nh_1 = qi;
vec4 em_1 = qj;
qk = max(max(qn.w, nh_1.w), em_1.w);
vec4 qo = qb;
vec4 ht_1 = qh;
vec4 ep_3 = qi;
vec4 hu_1 = qj;
float eq_2 = qk;
float er_3 = qg;
qb = (qo + (vec4(ht_1.x, ep_3.y, hu_1.z, eq_2) * er_3));
float qp = qd;
float es_1 = qg;
qd = (qp + es_1);
}
}
vec4 et_2 = qb;
float qq = qd;
return (et_2 / vec4(qq));
}
float qr(vec2 qs, vec2 qt) {
vec2 qu = vec2(0.0);
vec2 qv = vec2(0.0);
qu = qs;
qv = qt;
int bw_2 = fgU.hasUniformCorners;
if ((bw_2 == 1)) {
{
vec2 by_1 = qu;
vec2 dx_5 = qv;
vec4 bz_3 = fgU.cornerRadii;
vec4 oy_4 = fgU.cornerSmoothings;
float _e19 = nv(by_1, dx_5, bz_3.x, oy_4.x);
return _e19;
}
} else {
{
vec2 dy_4 = qu;
vec2 ke_3 = qv;
vec4 cb_2 = fgU.cornerRadii;
vec4 dz_4 = fgU.cornerSmoothings;
float _e28 = on(dy_4, ke_3, cb_2, dz_4);
return _e28;
}
}
}
vec2 qw(vec2 qx, vec2 qy, vec4 qz) {
vec2 rc = vec2(0.0);
vec2 rd = vec2(0.0);
vec4 re = vec4(0.0);
float r = 0.0;
vec2 rf = vec2(0.0);
bool rh = false;
vec2 ri = vec2(0.0);
float rj = 0.1;
float rk = 0.0;
float rl = 0.0;
float rm = 0.0;
rc = qx;
rd = qy;
re = qz;
int le_5 = fgU.hasUniformCorners;
if ((le_5 == 1)) {
{
vec2 bz_4 = rd;
vec2 oy_5 = rd;
vec4 dy_5 = re;
r = min(min(bz_4.x, oy_5.y), dy_5.x);
vec2 cc_5 = rc;
vec2 ea_2 = rd;
float ce_4 = r;
rf = (abs(cc_5) - (ea_2 - vec2(ce_4)));
vec2 kg_5 = rf;
vec2 rn = rf;
float ch_5 = fgU.bevelSize;
vec4 ci_4 = re;
float kh_2 = fgU.bevelSize;
rh = (max(kg_5.x, rn.y) <= (-(ch_5) * step(ci_4.x, kh_2)));
bool nc_1 = rh;
if (nc_1) {
{
return vec2(0.0, 0.0);
}
}
vec2 ed_6 = rf;
vec2 cn_2 = rf;
vec2 co_4 = rf;
ri = (ed_6 + vec2(max(-(min(cn_2.x, co_4.y)), 0.0)));
vec2 lg_2 = ri;
vec2 _e68 = u(lg_2);
vec2 eh_3 = rc;
return (_e68 * sign(eh_3));
}
} else {
{
vec2 hn_2 = rc;
vec2 nd_1 = rd;
vec4 ne_1 = re;
float _e75 = bm(hn_2, nd_1, ne_1);
rk = _e75;
vec2 nf_1 = rc;
float ek_3 = rj;
vec2 hq_2 = rd;
vec4 qn_1 = re;
float _e83 = bm((nf_1 + vec2(ek_3, 0.0)), hq_2, qn_1);
rl = _e83;
vec2 ll_1 = rc;
float em_2 = rj;
vec2 lm_2 = rd;
vec4 qo_1 = re;
float _e91 = bm((ll_1 + vec2(0.0, em_2)), lm_2, qo_1);
rm = _e91;
float ep_4 = rl;
float ro = rm;
float ni = rk;
float er_4 = rj;
return ((vec2(ep_4, ro) - vec2(ni)) / vec2(er_4));
}
}
}
vec2 rp(vec2 rq, vec2 rs, float refractionDistance) {
vec2 rt = vec2(0.0);
vec2 ru = vec2(0.0);
float rv = 0.0;
vec2 rw = vec2(0.0);
vec2 rx = vec2(0.0);
rt = rq;
ru = rs;
rv = refractionDistance;
vec2 le_6 = rt;
vec2 by_2 = ru;
vec4 dx_6 = fgU.cornerRadii;
float bz_5 = rv;
vec2 _e16 = qw(le_6, by_2, max(dx_6, vec4(bz_5)));
rw = _e16;
vec2 dy_6 = rt;
vec2 _e18 = u(dy_6);
rx = _e18;
vec2 dz_5 = rw;
vec2 cc_6 = rx;
float cd_1 = fgU.splay;
return mix(dz_5, cc_6, vec2(cd_1));
}
void rz() {
vec2 sa = vec2(0.0);
vec2 sb = vec2(0.0);
vec2 sc = vec2(0.0);
vec2 sd = vec2(0.0);
vec2 se = vec2(0.0);
float sf = 0.0;
float sg = 0.0;
float sh = 0.0;
float si = 0.0;
float sj = 0.0;
float sk = 0.0;
float sl = 0.0;
vec2 sm = vec2(0.0);
vec2 sn = vec2(0.0);
vec2 so = vec2(0.0);
vec4 sp = vec4(0.0);
float sq = 0.0;
float sr = 0.0;
float ss = 0.0;
float st = 0.0;
vec2 su = vec2(0.0);
vec2 sv = vec2(0.0);
float sw = 0.0;
float sx = 0.0;
float sy = 0.0;
vec2 sz = vec2(0.0);
float ta = 0.0;
mat3x3 hj_3 = fgU.tileToNodeSpace;
vec2 al_3 = t;
sa = (hj_3 * vec3(al_3.x, al_3.y, 1.0)).xy;
vec2 bz_6 = fgU.nodeSpaceCenterPoint;
sb = (bz_6 * 2.0);
vec2 lf_4 = sb;
sc = (lf_4 * 0.5);
vec2 dz_6 = fgU.nodeSpaceCenterPoint;
sd = dz_6;
vec2 cd_2 = sa;
vec2 ea_3 = fgU.nodeSpaceCenterPoint;
se = (cd_2 - ea_3);
vec2 cf_5 = se;
vec2 cg_3 = sc;
float _e58 = qr(cf_5, cg_3);
sf = _e58;
float eb_5 = fgU.refractionDistance;
float oz_2 = fgU.bevelSize;
float ch_6 = fgU.bevelSize;
float ci_5 = sf;
float _e72 = pa((-(eb_5) - oz_2), -(ch_6), ci_5);
sg = _e72;
float ck_1 = sg;
float cl_2 = fgU.refractionDistance;
sh = (pow(ck_1, l) * cl_2);
float ol_1 = fgU.refractionDistance;
si = (0.999 * ol_1);
float cn_3 = sh;
float ee_3 = fgU.refractionIntensity;
float cp_2 = si;
float cq_4 = si;
sj = clamp((cn_3 * ee_3), -(cp_2), cq_4);
float eg_3 = fgU.refractionIntensity;
float qm_1 = si;
sk = ((eg_3 * k) * qm_1);
float eh_4 = fgU.bevelSize;
float lj_2 = fgU.bevelSize;
float lk_2 = sf;
float _e114 = pa((-(eh_4) - 0.0001), (-(lj_2) * 0.3), lk_2);
sl = _e114;
vec2 ek_4 = se;
vec2 ho_1 = sc;
float hp_2 = fgU.bevelSize;
float ng_1 = fgU.refractionDistance;
vec2 _e124 = rp(ek_4, ho_1, max(hp_2, ng_1));
sm = _e124;
vec2 nh_2 = sm;
float el_2 = sj;
float em_3 = sk;
float hs_3 = sl;
sn = (-(nh_2) * mix(el_2, em_3, hs_3));
vec2 ht_2 = sa;
so = ht_2;
vec2 ni_1 = so;
vec2 eq_3 = sn;
so = (ni_1 + eq_3);
float er_5 = fgU.chromaticAberration;
if ((er_5 < 0.001)) {
{
vec2 qp_1 = so;
vec4 _e142 = pq(qp_1);
sp = _e142;
}
} else {
{
vec2 hv_2 = so;
vec2 et_3 = sn;
float qq_1 = fgU.chromaticAberration;
vec4 _e148 = pu(hv_2, et_3, qq_1);
sp = _e148;
}
}
float hw_1 = fgU.lightIntensity;
sq = hw_1;
float nj_1 = fgU.bevelSize;
sr = (nj_1 * 0.5);
float ev_2 = fgU.bevelSize;
float hx_2 = fgU.bevelSize;
float ex_1 = sf;
ss = smoothstep((-(ev_2) - 0.001), (-(hx_2) * m), ex_1);
float nm_1 = fgU.lightAngle;
float tc = fgU.frameRotation;
st = ((nm_1 - tc) + h);
vec2 ez_1 = se;
vec2 fa_1 = sc;
vec4 td = fgU.cornerRadii;
vec2 _e185 = qw(ez_1, fa_1, td);
su = _e185;
float fb_2 = st;
float ia_2 = st;
sv = vec2(cos(fb_2), sin(ia_2));
vec4 te = sp;
vec4 fc_2 = sp;
vec2 tf = su;
vec2 fd_2 = sv;
float nq_1 = ss;
float tg = sq;
vec3 ns_1 = (fc_2.xyz + vec3(((smoothstep(i, 1.0, dot(tf, -(fd_2))) * nq_1) * tg)));
sp.x = ns_1.x;
sp.y = ns_1.y;
sp.z = ns_1.z;
vec4 ik_2 = sp;
vec4 fg_1 = sp;
vec2 fj_1 = su;
vec2 il_1 = sv;
float th = ss;
float fk_2 = sq;
vec3 ti = (fg_1.xyz + vec3((((smoothstep(i, 1.0, dot(fj_1, il_1)) * th) * fk_2) * j)));
sp.x = ti.x;
sp.y = ti.y;
sp.z = ti.z;
float fr_1 = fgU.refractionDistance;
sw = fr_1;
float tj = sw;
float tk = fgU.bevelSize;
float tl = sf;
float _e248 = pa(-(tj), (-(tk) + 0.0001), tl);
sx = pow(_e248, 2.0);
vec2 tm = sm;
vec2 fx_1 = sv;
sy = dot(tm, fx_1);
vec4 tn = sp;
vec4 to = sp;
float fz_1 = sy;
float tp = sx;
float iu_1 = sq;
vec3 gd_2 = (to.xyz + vec3((((fz_1 * tp) * n) * iu_1)));
sp.x = gd_2.x;
sp.y = gd_2.y;
sp.z = gd_2.z;
int gh_1 = fgU.directComposite;
if ((gh_1 == 1)) {
{
vec4 tq = sp;
vec4 iw_1 = fgU.directCompositeBackgroundColor;
vec4 tr = sp;
sp = (tq + (iw_1 * (1.0 - tr.w)));
int ts = fgU.textureMaskDirectComposite;
if ((ts == 1)) {
{
vec2 ja_1 = t;
float tt = fgU.maskTextureSize;
float tu = fgU.maskTextureSize;
sz = ((floor((ja_1 * tt)) + vec2(0.5)) / vec2(tu));
vec2 jd_1 = sz;
vec4 tv = texture(fgTex1, vec2(jd_1));
ta = tv.w;
float tw = ta;
if ((tw == 0.0)) {
{
discard;
}
}
}
} else {
float tx = sf;
if ((tx > 0.0)) {
{
discard;
}
}
}
}
}
vec4 ty = sp;
fig_FragColor = ty;
return;
}
void main() {
vec2 tz = _vs2fs_location0;
t = tz;
rz();
vec4 ea_4 = fig_FragColor;
c _tmp_return = c(ea_4);
_fs2p_location0 = _tmp_return.fig_FragColor;
return;
}
""";
  static final String MASK_BACKGROUND_BLUR_TILE_VERTEX = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
vec4 quad;
};
struct c {
vec2 d;
vec4 e;
};
uniform UniformBlock fgU;
vec2 h = vec2(0.0);
vec2 d = vec2(0.0);
vec4 e = vec4(0.0);
layout(location = 0) in vec2 _p2vs_location0;
smooth out vec2 _vs2fs_location0;
void i() {
vec4 j = fgU.quad;
vec4 k = fgU.quad;
vec2 l = h;
d = mix(j.xy, k.zw, l);
vec2 m = d;
vec2 n = ((m * 2.0) - vec2(1.0));
e = vec4(n.x, n.y, 0.0, 1.0);
vec4 o = e;
e.y = (o.y * -1.0);
return;
}
void main() {
vec2 p = _p2vs_location0;
h = p;
i();
vec2 q = d;
vec4 m_1 = e;
c _tmp_return = c(q, m_1);
_vs2fs_location0 = _tmp_return.d;
gl_Position = _tmp_return.e;
gl_Position.y = -gl_Position.y;
return;
}
""";
  static final String MASK_BACKGROUND_BLUR_TILE_FRAGMENT = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
vec4 quad;
};
struct c {
vec4 fig_FragColor;
};
uniform highp sampler2D fgTex0;
uniform highp sampler2D fgTex1;
vec2 h = vec2(0.0);
vec4 fig_FragColor = vec4(0.0);
smooth in vec2 _vs2fs_location0;
layout(location = 0) out vec4 _fs2p_location0;
void i() {
vec2 j = h;
vec4 k = texture(fgTex1, vec2(j));
if ((k.w == 0.0)) {
{
discard;
}
}
vec2 l = h;
vec4 m = texture(fgTex0, vec2(l));
fig_FragColor = m;
return;
}
void main() {
vec2 n = _vs2fs_location0;
h = n;
i();
vec4 o = fig_FragColor;
c _tmp_return = c(o);
_fs2p_location0 = _tmp_return.fig_FragColor;
return;
}
""";
  static final String MASK_INNER_SHADOW_TILE_VERTEX = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
vec4 quad;
vec4 color;
};
struct c {
vec2 d;
vec4 e;
};
uniform UniformBlock fgU;
vec2 h = vec2(0.0);
vec2 d = vec2(0.0);
vec4 e = vec4(0.0);
layout(location = 0) in vec2 _p2vs_location0;
smooth out vec2 _vs2fs_location0;
void i() {
vec4 j = fgU.quad;
vec4 k = fgU.quad;
vec2 l = h;
d = mix(j.xy, k.zw, l);
vec2 m = d;
vec2 n = ((m * 2.0) - vec2(1.0));
e = vec4(n.x, n.y, 0.0, 1.0);
vec4 o = e;
e.y = (o.y * -1.0);
return;
}
void main() {
vec2 p = _p2vs_location0;
h = p;
i();
vec2 q = d;
vec4 m_1 = e;
c _tmp_return = c(q, m_1);
_vs2fs_location0 = _tmp_return.d;
gl_Position = _tmp_return.e;
gl_Position.y = -gl_Position.y;
return;
}
""";
  static final String MASK_INNER_SHADOW_TILE_FRAGMENT = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
vec4 quad;
vec4 color;
};
struct c {
vec4 fig_FragColor;
};
uniform UniformBlock fgU;
uniform highp sampler2D fgTex0;
uniform highp sampler2D fgTex1;
vec2 h = vec2(0.0);
vec4 fig_FragColor = vec4(0.0);
smooth in vec2 _vs2fs_location0;
layout(location = 0) out vec4 _fs2p_location0;
void i() {
vec2 j = h;
vec4 k = texture(fgTex0, vec2(j));
vec2 l = h;
vec4 m = texture(fgTex1, vec2(l));
vec4 n = fgU.color;
fig_FragColor = (((1.0 - k.w) * m.w) * n);
return;
}
void main() {
vec2 o = _vs2fs_location0;
h = o;
i();
vec4 n_1 = fig_FragColor;
c _tmp_return = c(n_1);
_fs2p_location0 = _tmp_return.fig_FragColor;
return;
}
""";
  static final String GLASS_MASKED_FRAGMENT = """
#version 300 es
precision highp float;
precision highp int;
struct UniformBlock {
mat3x3 nodeToTileSpace;
mat3x3 tileToNodeSpace;
vec4 quad;
vec4 cornerRadii;
vec4 cornerSmoothings;
vec4 tintColor;
vec4 directCompositeBackgroundColor;
vec2 nodeSpaceCenterPoint;
float maskTextureSize;
int hasUniformCorners;
float tileExpansionScale;
float splay;
float frameRotation;
float refractionIntensity;
float refractionDistance;
float lightIntensity;
float lightAngle;
float bevelSize;
float chromaticAberration;
int directComposite;
int textureMaskDirectComposite;
float dummyPadding0_;
};
struct c {
vec4 fig_FragColor;
};
const int d = 2;
const int e = 3;
const float f = 1.0;
const float h = 1.5707964;
const float i = 0.35;
const float j = 0.6;
const float k = 0.2;
const float l = 3.5;
const float m = 0.2;
const float n = 0.05;
const int o = 8;
uniform UniformBlock fgU;
uniform highp sampler2D fgTex0;
uniform highp sampler2D fgTex1;
vec2 t = vec2(0.0);
vec4 fig_FragColor = vec4(0.0);
smooth in vec2 _vs2fs_location0;
uniform highp sampler2D fgMask;
layout(location = 0) out vec4 _fs2p_location0;
vec2 u(vec2 v) {
vec2 ac = vec2(0.0);
float ad = 0.0;
vec2 ae = vec2(0.0);
ac = v;
vec2 af = ac;
vec2 ah = ac;
ad = dot(af, ah);
float ai = ad;
if ((ai > 1e-10)) {
vec2 aj = ac;
float ak = ad;
ae = (aj / vec2(sqrt(ak)));
} else {
ae = vec2(0.0, 0.0);
}
vec2 al = ae;
return al;
}
float am(vec2 an, vec2 ao) {
vec2 ap = vec2(0.0);
vec2 aq = vec2(0.0);
vec2 at = vec2(0.0);
ap = an;
aq = ao;
vec2 au = ap;
vec2 ai_1 = aq;
at = (abs(au) - ai_1);
vec2 aj_1 = at;
vec2 av = at;
vec2 aw = at;
return (length(max(aj_1, vec2(0.0))) + min(max(av.x, aw.y), 0.0));
}
float ax(vec2 ay, vec2 az, float bc) {
vec2 bd = vec2(0.0);
vec2 be = vec2(0.0);
float bf = 0.0;
float bh = 0.0;
bd = ay;
be = az;
bf = bc;
float ai_2 = bf;
vec2 bi = be;
vec2 aj_2 = be;
bh = min(ai_2, min(bi.x, aj_2.y));
vec2 av_1 = bd;
vec2 bj = be;
float aw_1 = bh;
float _e19 = am(av_1, (bj - vec2(aw_1)));
float bl = bh;
return (_e19 - bl);
}
float bm(vec2 bn, vec2 bo, vec4 bp) {
vec2 bq = vec2(0.0);
vec2 bs = vec2(0.0);
vec4 bt = vec4(0.0);
float bu = -9999999.0;
vec2 size = vec2(0.0);
bq = bn;
bs = bo;
bt = bp;
vec2 aj_3 = bs;
size = (aj_3 * 2.0);
float bv = bu;
vec2 av_2 = bq;
vec2 bk = bs;
vec2 bw = size;
vec4 bx = bt;
float _e23 = ax(((av_2 * vec2(1.0, 1.0)) + bk), bw, bx.x);
bu = max(bv, _e23);
float bz = bu;
vec2 ca = bq;
vec2 cb = bs;
vec2 cc = size;
vec4 cd = bt;
float _e36 = ax(((ca * vec2(-1.0, 1.0)) + cb), cc, cd.y);
bu = max(bz, _e36);
float cf = bu;
vec2 cg = bq;
vec2 ch = bs;
vec2 ci = size;
vec4 cj = bt;
float _e49 = ax(((cg * vec2(-1.0, -1.0)) + ch), ci, cj.z);
bu = max(cf, _e49);
float cl = bu;
vec2 cm = bq;
vec2 cn = bs;
vec2 co = size;
vec4 cp = bt;
float _e62 = ax(((cm * vec2(1.0, -1.0)) + cn), co, cp.w);
bu = max(cl, _e62);
float cr = bu;
return cr;
}
mat2x2 cs(float ct) {
float cu = 0.0;
float cv = 0.0;
float cw = 0.0;
cu = ct;
float af_1 = cu;
cv = cos(af_1);
float cx = cu;
cw = sin(cx);
float cy = cv;
float aj_4 = cw;
float cz = cw;
float da = cv;
return mat2x2(vec2(cy, -(aj_4)), vec2(cz, da));
}
int db(float a, float b, float dc, inout vec3 dd) {
float de = 0.0;
float df = 0.0;
float dg = 0.0;
float dh = 0.0;
float di = 0.0;
float dj = 0.0;
float dk = 0.0;
float dl = 0.0;
float z = 0.0;
float dm = 0.0;
float dn = 0.0;
float dp = 0.0;
float dq = 0.0;
float dr = 0.0;
float ds = 0.0;
float dt = 0.0;
float du = 0.0;
vec3 dv = vec3(0.0);
vec3 dw = vec3(0.0);
de = a;
df = b;
dg = dc;
float ak_1 = df;
float cz_1 = de;
float da_1 = de;
dh = (ak_1 - ((cz_1 * da_1) / 3.0));
float al_1 = de;
float bl_1 = de;
float bx_1 = de;
float dx = df;
float dy = dg;
di = (((al_1 * (((2.0 * bl_1) * bx_1) - (9.0 * dx))) / 27.0) + dy);
float dz = dh;
float cc_1 = dh;
float ea = dh;
dj = ((dz * cc_1) * ea);
float cf_1 = di;
float cg_1 = di;
float eb = dj;
dk = ((cf_1 * cg_1) + ((4.0 * eb) / 27.0));
float ci_1 = de;
dl = (-(ci_1) / 3.0);
float cl_1 = dk;
if ((cl_1 >= 0.0)) {
{
float ec = dk;
z = sqrt(ec);
float ed = di;
float ee = z;
dm = ((-(ed) + ee) / 2.0);
float ef = di;
float eg = z;
dn = ((-(ef) - eg) / 2.0);
float eh = dm;
float ei = dm;
dm = (sign(eh) * pow(abs(ei), 0.33333334));
float ej = dn;
float ek = dn;
dn = (sign(ej) * pow(abs(ek), 0.33333334));
float el = dl;
float em = dm;
float en = dn;
dd.x = ((el + em) + en);
float eo = dd.x;
float ep = de;
float eq = dd.x;
float er = df;
float es = dd.x;
float et = dg;
dp = (((((eo + ep) * eq) + er) * es) + et);
float eu = dd.x;
float ev = de;
float ew = dd.x;
float ex = df;
dq = ((((3.0 * eu) + (2.0 * ev)) * ew) + ex);
float ey = dd.x;
float ez = dp;
float fa = dq;
dd.x = (ey - (ez / fa));
return 1;
}
}
float fb = dh;
dr = sqrt((-(fb) / 3.0));
float fc = dj;
float fd = di;
ds = (acos(((-(sqrt((-27.0 / fc))) * fd) / 2.0)) / 3.0);
float fe = ds;
dt = cos(fe);
float ff = ds;
du = (sin(ff) * 1.7320508);
float fg = dl;
float fh = dr;
float fi = dt;
float fj = dt;
dd.x = (fg + (fh * (fi + fj)));
float fk = dl;
float fl = dr;
float fm = du;
float fo = dt;
dd.y = (fk - (fl * (fm + fo)));
float fp = dl;
float fq = dr;
float fr = du;
float fs = dt;
dd.z = (fp + (fq * (fr - fs)));
vec3 ft = dd;
float fu = de;
vec3 fv = dd;
float fw = df;
vec3 fx = dd;
float fy = dg;
dv = (((((ft + vec3(fu)) * fv) + vec3(fw)) * fx) + vec3(fy));
vec3 fz = dd;
float gc = de;
vec3 gd = dd;
float ge = df;
dw = ((((3.0 * fz) + vec3((2.0 * gc))) * gd) + vec3(ge));
vec3 gf = dd;
vec3 gh = dv;
vec3 gi = dw;
dd = (gf - (gh / gi));
return 3;
}
float gj(vec2 gk, vec2 gl, vec2 gm, vec2 gn, vec2 go) {
vec2 gp = vec2(0.0);
vec2 gq = vec2(0.0);
vec2 gs = vec2(0.0);
vec2 gt = vec2(0.0);
vec2 gu = vec2(0.0);
float gv = 0.0;
float gw = 0.0;
float gx = 0.0;
float gy = 0.0;
vec3 gz = vec3(0.0);
int ha = 0;
int hb = 0;
int hc = 0;
float hd = 0.0;
float he = 0.0;
vec2 hf = vec2(0.0);
vec2 hg = vec2(0.0);
vec2 hh = vec2(0.0);
vec2 hi = vec2(0.0);
bool local = false;
bool local_1 = false;
bool local_2 = false;
bool local_3 = false;
bool local_4 = false;
bool local_5 = false;
bool local_6 = false;
gp = gk;
gq = gl;
gs = gm;
gt = gn;
gu = go;
vec2 bv_1 = gq;
vec2 hj = gs;
vec2 bx_2 = gt;
vec2 bz_1 = gu;
gv = (((-(bv_1.y) + (3.0 * hj.y)) - (3.0 * bx_2.y)) + bz_1.y);
vec2 dy_1 = gq;
vec2 cc_2 = gs;
vec2 cf_2 = gt;
gw = (((3.0 * dy_1.y) - (6.0 * cc_2.y)) + (3.0 * cf_2.y));
vec2 hk = gq;
vec2 cj_1 = gs;
gx = ((-3.0 * hk.y) + (3.0 * cj_1.y));
vec2 cm_1 = gq;
vec2 ec_1 = gp;
gy = (cm_1.y - ec_1.y);
float ee_1 = gw;
float co_1 = gv;
float hl = gx;
float cq = gv;
float cr_1 = gy;
float eg_1 = gv;
int _e79 = db((ee_1 / co_1), (hl / cq), (cr_1 / eg_1), gz);
ha = _e79;
bool loop_init = true;
while(true) {
if (!loop_init) {
int ej_1 = hc;
hc = (ej_1 + 1);
}
loop_init = false;
int hn = hc;
if (!((hn < 3))) {
break;
}
{
int ho = hc;
int hp = ha;
if ((ho < hp)) {
{
int hq = hc;
float hr = gz[hq];
int el_1 = hc;
float hs = gz[el_1];
if ((hr >= 0.0)) {
local = (hs <= 1.0);
} else {
local = false;
}
bool _e100 = local;
if (_e100) {
{
int ht = hc;
float ep_1 = gz[ht];
hd = ep_1;
vec2 hu = gq;
vec2 er_1 = gs;
vec2 hv = gt;
vec2 hw = gu;
float eu_1 = hd;
vec2 ev_1 = gq;
vec2 hx = gs;
vec2 hy = gt;
float ey_1 = hd;
vec2 hz = gq;
vec2 ia = gs;
float ib = hd;
vec2 ic = gq;
he = (((((((((-(hu.x) + (3.0 * er_1.x)) - (3.0 * hv.x)) + hw.x) * eu_1) + (((3.0 * ev_1.x) - (6.0 * hx.x)) + (3.0 * hy.x))) * ey_1) + ((-3.0 * hz.x) + (3.0 * ia.x))) * ib) + ic.x);
float ie = he;
vec2 ig = gp;
if ((ie < ig.x)) {
{
int ih = hb;
hb = (ih + 1);
}
}
}
}
}
}
}
}
vec2 fe_1 = gq;
vec2 ii = gs;
hf = (fe_1.xy - ii.xy);
vec2 ij = gt;
vec2 ik = gu;
hg = (ij.xy - ik.xy);
vec2 fi_1 = hf;
vec2 il = hf;
hh = vec2(fi_1.y, -(il.x));
vec2 fk_1 = hg;
vec2 fm_1 = hg;
hi = vec2(fk_1.y, -(fm_1.x));
vec2 im = gq;
vec2 fp_1 = gs;
if ((im.y < fp_1.y)) {
{
vec2 fs_1 = gp;
vec2 io = gq;
vec2 fu_1 = gp;
vec2 ip = gq;
vec2 iq = hh;
if ((fs_1.y <= io.y)) {
local_1 = (dot((fu_1 - ip.xy), iq) < 0.0);
} else {
local_1 = false;
}
bool _e207 = local_1;
if (_e207) {
{
int ir = hb;
hb = (ir + 1);
}
}
}
} else {
{
vec2 is = gp;
vec2 it = gq;
vec2 gc_1 = gp;
vec2 iu = gq;
vec2 gd_1 = hh;
if (!((is.y <= it.y))) {
local_2 = !((dot((gc_1 - iu.xy), gd_1) < 0.0));
} else {
local_2 = false;
}
bool _e229 = local_2;
if (_e229) {
{
int gf_1 = hb;
hb = (gf_1 + 1);
}
}
}
}
vec2 iv = gt;
vec2 iw = gu;
if ((iv.y < iw.y)) {
{
vec2 ix = gp;
vec2 iy = gu;
vec2 iz = gp;
vec2 ja = gu;
vec2 jb = hi;
if (!((ix.y <= iy.y))) {
local_3 = (dot((iz - ja.xy), jb) < 0.0);
} else {
local_3 = false;
}
bool _e255 = local_3;
if (_e255) {
{
int jc = hb;
hb = (jc + 1);
}
}
}
} else {
{
vec2 jd = gp;
vec2 je = gu;
vec2 jf = gp;
vec2 jg = gu;
vec2 jh = hi;
if ((jd.y <= je.y)) {
local_4 = !((dot((jf - jg.xy), jh) < 0.0));
} else {
local_4 = false;
}
bool _e276 = local_4;
if (_e276) {
{
int ji = hb;
hb = (ji + 1);
}
}
}
}
int jj = hb;
int jk = hb;
int jl = hb;
if (!((jj == 0))) {
local_5 = (jk == 2);
} else {
local_5 = true;
}
bool _e291 = local_5;
if (!(_e291)) {
local_6 = (jl == 4);
} else {
local_6 = true;
}
bool _e298 = local_6;
if (_e298) {
{
return 1.0;
}
} else {
{
return -1.0;
}
}
}
float jm(float jn, vec2 jo, vec2 jp, vec2 jq, vec2 jr) {
float js = 0.0;
vec2 jt = vec2(0.0);
vec2 ju = vec2(0.0);
vec2 jv = vec2(0.0);
vec2 jw = vec2(0.0);
vec2 jx = vec2(0.0);
vec2 jy = vec2(0.0);
vec2 jz = vec2(0.0);
vec2 ka = vec2(0.0);
vec2 kb = vec2(0.0);
float kc = 0.0;
float kd = 0.0;
js = jn;
jt = jo;
ju = jp;
jv = jq;
jw = jr;
vec2 bv_2 = jv;
float av_3 = js;
vec2 bj_1 = jw;
jx = (bv_2 + (av_3 * bj_1));
vec2 bk_1 = ju;
float bl_2 = js;
vec2 bw_1 = jx;
jy = (bk_1 + (bl_2 * bw_1));
vec2 dx_1 = jx;
float bz_2 = js;
vec2 ca_1 = jw;
jz = (dx_1 + (bz_2 * ca_1));
vec2 dy_2 = jt;
float ke = js;
vec2 cb_1 = jy;
ka = (dy_2 + (ke * cb_1));
vec2 ea_1 = jy;
float ce = js;
vec2 kf = jz;
kb = (ea_1 + (ce * kf));
vec2 kg = kb;
vec2 eb_1 = kb;
kc = dot(kg, eb_1);
vec2 hk_1 = kb;
vec2 ch_1 = ka;
kd = dot(hk_1, ch_1);
float cj_2 = js;
float kh = kd;
float ki = kc;
return (cj_2 - ((f * kh) / ki));
}
float kj(vec2 kk, vec2 kl, vec2 km, vec2 kn, vec2 ko) {
vec2 kp = vec2(0.0);
vec2 kq = vec2(0.0);
vec2 kr = vec2(0.0);
vec2 ks = vec2(0.0);
vec2 kt = vec2(0.0);
vec2 ku = vec2(0.0);
vec2 kv = vec2(0.0);
vec2 kw = vec2(0.0);
vec2 kx = vec2(0.0);
float ky = 1e38;
float kz = 0.0;
float la = 0.0;
int lb = 0;
int lc = 0;
vec2 ld = vec2(0.0);
kp = kk;
kq = kl;
kr = km;
ks = kn;
kt = ko;
vec2 bv_3 = kq;
vec2 aw_2 = kr;
vec2 bl_3 = ks;
vec2 le = kt;
ku = (((-(bv_3) + (3.0 * aw_2)) - (3.0 * bl_3)) + le);
vec2 ca_2 = kq;
vec2 lf = kr;
vec2 dz_1 = ks;
kv = (((3.0 * ca_2) - (6.0 * lf)) + (3.0 * dz_1));
vec2 cf_3 = kq;
vec2 kg_1 = kr;
kw = ((-3.0 * cf_3) + (3.0 * kg_1));
vec2 hk_2 = kq;
vec2 ch_2 = kp;
kx = (hk_2 - ch_2);
bool loop_init_1 = true;
while(true) {
if (!loop_init_1) {
int ed_1 = lb;
lb = (ed_1 + 1);
}
loop_init_1 = false;
int ec_2 = lb;
if (!((ec_2 < e))) {
break;
}
{
float co_2 = kz;
la = co_2;
lc = 0;
bool loop_init_2 = true;
while(true) {
if (!loop_init_2) {
int eg_2 = lc;
lc = (eg_2 + 1);
}
loop_init_2 = false;
int cq_1 = lc;
if (!((cq_1 < d))) {
break;
}
{
float lg = la;
vec2 hm = kx;
vec2 eh_1 = kw;
vec2 lh = kv;
vec2 ei_1 = ku;
float _e71 = jm(lg, hm, eh_1, lh, ei_1);
la = _e71;
}
}
float lj = la;
la = clamp(lj, 0.0, 1.0);
vec2 lk = ku;
float ej_2 = la;
vec2 ek_1 = kv;
float hp_1 = la;
vec2 hq_1 = kw;
float hr_1 = la;
vec2 ll = kx;
ld = ((((((lk * ej_2) + ek_1) * hp_1) + hq_1) * hr_1) + ll);
float hs_1 = ky;
vec2 en_1 = ld;
vec2 lm = ld;
ky = min(hs_1, dot(en_1, lm));
float eo_1 = kz;
kz = (eo_1 + 0.5);
}
}
float ln = ky;
return ln;
}
float lo(vec2 lp, vec2 lq, vec2 lr, vec2 ls, vec2 lt) {
vec2 lu = vec2(0.0);
vec2 lv = vec2(0.0);
vec2 lw = vec2(0.0);
vec2 lx = vec2(0.0);
vec2 ly = vec2(0.0);
lu = lp;
lv = lq;
lw = lr;
lx = ls;
ly = lt;
vec2 bv_4 = lu;
vec2 av_4 = lv;
vec2 bj_2 = lw;
vec2 aw_3 = lx;
vec2 hj_1 = ly;
float _e15 = kj(bv_4, av_4, bj_2, aw_3, hj_1);
return sqrt(_e15);
}
float lz(vec2 ma, float mb, float mc) {
vec2 md = vec2(0.0);
float me = 0.0;
float mf = 0.0;
float mg = 3.1415927;
float mh = 0.0;
float mi = 1.4142135;
float mj = 0.0;
float mk = 0.0;
float ml = 0.0;
float mm = 0.0;
float mn = 0.0;
float mo = 0.0;
float mp = 0.0;
float mq = 0.0;
float mr = 0.0;
vec2 ms = vec2(0.0);
float mt = 0.0;
vec2 mu = vec2(0.0);
vec2 mv = vec2(0.0);
vec2 mw = vec2(0.0);
vec2 mx = vec2(0.0);
vec2 my = vec2(0.0);
float mz = 0.0;
float na = 0.0;
md = ma;
me = mb;
mf = mc;
float cz_2 = mg;
mh = (cz_2 * 0.5);
float al_2 = mh;
float bl_4 = mf;
mj = ((0.5 * al_2) * bl_4);
float le_1 = mh;
float dx_2 = mf;
mk = (le_1 * (1.0 - dx_2));
float lf_1 = mf;
float ke_1 = me;
ml = ((1.0 + lf_1) * ke_1);
float cc_3 = mj;
mm = tan(cc_3);
float ce_1 = mk;
float nb = me;
float eb_2 = mi;
mn = ((sin((ce_1 * 0.5)) * nb) * eb_2);
float hk_3 = me;
float ch_3 = mj;
float ck = mj;
mo = ((hk_3 * tan((ch_3 * 0.5))) * cos(ck));
float nc = mo;
float ec_3 = mm;
mp = (nc * ec_3);
float ed_2 = ml;
float cn_1 = mn;
float cp_1 = mm;
float cq_2 = mo;
mq = (((ed_2 - cn_1) - ((1.0 + cp_1) * cq_2)) / 3.0);
float hm_1 = mq;
mr = (2.0 * hm_1);
float ei_2 = mg;
mat2x2 _e86 = cs((ei_2 * -0.25));
vec2 ne = md;
md = (_e86 * ne);
vec2 nf = md;
md.x = -(abs(nf.x));
vec2 ng = md;
float nh = me;
ms = (ng + (vec2(0.0, 1.414213) * nh));
vec2 hs_2 = ms;
vec2 lm_1 = ms;
mt = atan(hs_2.x, lm_1.y);
float ep_2 = mg;
mat2x2 _e109 = cs((ep_2 * 0.25));
vec2 eq_1 = md;
md = (_e109 * eq_1);
float er_2 = ml;
mu = vec2(-(er_2), 0.0);
vec2 hv_1 = mu;
float et_1 = mr;
mv = (hv_1 + vec2(et_1, 0.0));
vec2 nj = mv;
float eu_2 = mq;
mw = (nj + vec2(eu_2, 0.0));
vec2 nk = mw;
float nl = mo;
float hx_1 = mp;
mx = (nk + vec2(nl, -(hx_1)));
vec2 hy_1 = md;
float nm = ml;
my = (hy_1 + vec2(nm));
vec2 ey_2 = my;
if ((ey_2.x < 0.0)) {
{
vec2 hz_1 = my;
float fb_1 = ml;
return (hz_1.y - fb_1);
}
} else {
float ia_1 = mt;
float nn = mk;
if ((abs(ia_1) < (nn * 0.5))) {
{
vec2 fc_1 = ms;
float no = me;
return (length(fc_1) - no);
}
}
}
vec2 fd_1 = md;
vec2 ie_1 = mu;
vec2 ig_1 = mv;
vec2 np = mw;
vec2 nq = mx;
float _e159 = lo(fd_1, ie_1, ig_1, np, nq);
mz = _e159;
vec2 nr = md;
vec2 fe_2 = mu;
vec2 ns = mv;
vec2 ii_1 = mw;
vec2 ff_1 = mx;
float _e165 = gj(nr, fe_2, ns, ii_1, ff_1);
na = -(_e165);
float nu = mz;
float ik_1 = na;
return (nu * ik_1);
}
float nv(vec2 nw, vec2 nx, float ny, float nz) {
vec2 oa = vec2(0.0);
vec2 ob = vec2(0.0);
float oc = 0.0;
float od = 0.0;
float oe = 0.0;
float og = 0.0;
float oh = 0.0;
float oi = 0.0;
float oj = 0.0;
vec2 ok = vec2(0.0);
oa = nw;
ob = nx;
oc = ny;
od = nz;
float cz_3 = oc;
if ((cz_3 <= 1e-6)) {
{
vec2 av_5 = oa;
vec2 bj_3 = ob;
float _e19 = am(av_5, bj_3);
return _e19;
}
}
vec2 hj_2 = ob;
vec2 bk_2 = ob;
oe = min(hj_2.x, bk_2.y);
float le_2 = oc;
float dx_3 = od;
og = (le_2 * (1.0 + dx_3));
float lf_2 = og;
float dy_3 = oe;
float dz_2 = oc;
oh = (max(0.0, (lf_2 - dy_3)) / dz_2);
float ce_2 = od;
float kf_1 = oh;
oi = max(0.0, (ce_2 - kf_1));
float kg_2 = oe;
float eb_3 = oc;
oj = min(kg_2, eb_3);
float hk_4 = oi;
if ((hk_4 <= 1e-6)) {
{
vec2 ci_2 = oa;
vec2 cj_3 = ob;
float kh_1 = oj;
float _e51 = ax(ci_2, cj_3, kh_1);
return _e51;
}
}
vec2 ki_1 = oa;
vec2 cm_2 = ob;
ok = (abs(ki_1) - cm_2);
vec2 ol = ok;
float om = oj;
float ed_3 = oi;
float _e59 = lz(ol, om, ed_3);
return _e59;
}
float on(vec2 oo, vec2 op, vec4 oq, vec4 or) {
vec2 os = vec2(0.0);
vec2 ot = vec2(0.0);
vec4 ou = vec4(0.0);
vec4 ov = vec4(0.0);
float ow = 0.0;
vec2 ox = vec2(0.0);
os = oo;
ot = op;
ou = oq;
ov = or;
vec2 cz_4 = os;
vec2 da_2 = ot;
float _e12 = am(cz_4, da_2);
ow = _e12;
vec2 bj_4 = ot;
ox = (bj_4 * 2.0);
float bk_3 = ow;
vec2 bl_5 = os;
vec2 dx_4 = ot;
vec2 ca_3 = ox;
vec4 oy = ou;
vec4 lf_3 = ov;
float _e29 = nv(((bl_5 * vec2(1.0, 1.0)) + dx_4), ca_3, oy.x, lf_3.x);
ow = max(bk_3, _e29);
float dz_3 = ow;
vec2 cc_4 = os;
vec2 cg_2 = ot;
vec2 kg_3 = ox;
vec4 eb_4 = ou;
vec4 oz = ov;
float _e44 = nv(((cc_4 * vec2(-1.0, 1.0)) + cg_2), kg_3, eb_4.y, oz.y);
ow = max(dz_3, _e44);
float ci_3 = ow;
vec2 cj_4 = os;
vec2 ec_4 = ot;
vec2 om_1 = ox;
vec4 ed_4 = ou;
vec4 ee_2 = ov;
float _e59 = nv(((cj_4 * vec2(-1.0, -1.0)) + ec_4), om_1, ed_4.z, ee_2.z);
ow = max(ci_3, _e59);
float cq_3 = ow;
vec2 ef_1 = os;
vec2 hm_2 = ot;
vec2 lh_1 = ox;
vec4 ei_3 = ou;
vec4 lj_1 = ov;
float _e74 = nv(((ef_1 * vec2(1.0, -1.0)) + hm_2), lh_1, ei_3.w, lj_1.w);
ow = max(cq_3, _e74);
float lk_1 = ow;
return lk_1;
}
float pa(float pb, float pc, float pd) {
float pe = 0.0;
float pf = 0.0;
float pg = 0.0;
pe = pb;
pf = pc;
pg = pd;
float le_3 = pg;
float by = pe;
float ca_4 = pf;
float oy_1 = pe;
return clamp(((le_3 - by) / max(1e-5, (ca_4 - oy_1))), 0.0, 1.0);
}
vec2 ph(vec2 pi) {
vec2 pj = vec2(0.0);
vec2 pk = vec2(0.0);
vec2 pl = vec2(0.0);
pj = pi;
mat3x3 bk_4 = fgU.nodeToTileSpace;
vec2 bl_6 = pj;
pk = (bk_4 * vec3(bl_6.x, bl_6.y, 1.0)).xy;
vec2 oy_2 = pk;
float ke_2 = fgU.tileExpansionScale;
pl = (((oy_2 - vec2(0.5)) * ke_2) + vec2(0.5));
vec2 ce_3 = pl;
return ce_3;
}
vec2 pm(vec2 pn) {
vec2 po = vec2(0.0);
vec2 pp = vec2(0.0);
po = pn;
mat3x3 bk_5 = fgU.nodeToTileSpace;
vec2 bl_7 = po;
pp = (bk_5 * vec3(bl_7.x, bl_7.y, 1.0)).xy;
vec2 oy_3 = pp;
return oy_3;
}
vec4 pq(vec2 pr) {
vec2 ps = vec2(0.0);
vec2 pt = vec2(0.0);
ps = pr;
vec2 bk_6 = ps;
vec2 _e4 = ph(bk_6);
pt = _e4;
vec2 bx_3 = pt;
vec4 le_4 = texture(fgTex0, vec2(bx_3));
return le_4;
}
vec4 pu(vec2 pv, vec2 pw, float px) {
vec2 py = vec2(0.0);
vec2 pz = vec2(0.0);
float qa = 0.0;
vec4 qb = vec4(0.0, 0.0, 0.0, 0.0);
float qc = 0.14285715;
float qd = 0.0;
int qe = 0;
float qf = 0.0;
float qg = 0.0;
vec4 qh = vec4(0.0);
vec4 qi = vec4(0.0);
vec4 qj = vec4(0.0);
float qk = 0.0;
py = pv;
pz = pw;
qa = px;
bool loop_init_3 = true;
while(true) {
if (!loop_init_3) {
int kg_4 = qe;
qe = (kg_4 + 1);
}
loop_init_3 = false;
int cf_4 = qe;
if (!((cf_4 < o))) {
break;
}
{
int oz_1 = qe;
float ch_4 = qc;
qf = ((float(oz_1) * ch_4) - 0.5);
float ki_2 = qf;
qg = (1.0 - abs((ki_2 * 2.0)));
vec2 om_2 = py;
float ed_5 = qf;
float co_3 = qa;
vec2 hl_1 = pz;
vec4 _e49 = pq((om_2 + (((ed_5 + 0.5) * co_3) * hl_1)));
qh = _e49;
vec2 ql = py;
float qm = qf;
float lg_1 = qa;
vec2 eh_2 = pz;
vec4 _e57 = pq((ql + ((qm * lg_1) * eh_2)));
qi = _e57;
vec2 hn_1 = py;
float nd = qf;
float ej_3 = qa;
vec2 ek_2 = pz;
vec4 _e67 = pq((hn_1 + (((nd - 0.5) * ej_3) * ek_2)));
qj = _e67;
vec4 qn = qh;
vec4 nh_1 = qi;
vec4 em_1 = qj;
qk = max(max(qn.w, nh_1.w), em_1.w);
vec4 qo = qb;
vec4 ht_1 = qh;
vec4 ep_3 = qi;
vec4 hu_1 = qj;
float eq_2 = qk;
float er_3 = qg;
qb = (qo + (vec4(ht_1.x, ep_3.y, hu_1.z, eq_2) * er_3));
float qp = qd;
float es_1 = qg;
qd = (qp + es_1);
}
}
vec4 et_2 = qb;
float qq = qd;
return (et_2 / vec4(qq));
}
float qr(vec2 qs, vec2 qt) {
vec2 qu = vec2(0.0);
vec2 qv = vec2(0.0);
qu = qs;
qv = qt;
int bw_2 = fgU.hasUniformCorners;
if ((bw_2 == 1)) {
{
vec2 by_1 = qu;
vec2 dx_5 = qv;
vec4 bz_3 = fgU.cornerRadii;
vec4 oy_4 = fgU.cornerSmoothings;
float _e19 = nv(by_1, dx_5, bz_3.x, oy_4.x);
return _e19;
}
} else {
{
vec2 dy_4 = qu;
vec2 ke_3 = qv;
vec4 cb_2 = fgU.cornerRadii;
vec4 dz_4 = fgU.cornerSmoothings;
float _e28 = on(dy_4, ke_3, cb_2, dz_4);
return _e28;
}
}
}
vec2 qw(vec2 qx, vec2 qy, vec4 qz) {
vec2 rc = vec2(0.0);
vec2 rd = vec2(0.0);
vec4 re = vec4(0.0);
float r = 0.0;
vec2 rf = vec2(0.0);
bool rh = false;
vec2 ri = vec2(0.0);
float rj = 0.1;
float rk = 0.0;
float rl = 0.0;
float rm = 0.0;
rc = qx;
rd = qy;
re = qz;
int le_5 = fgU.hasUniformCorners;
if ((le_5 == 1)) {
{
vec2 bz_4 = rd;
vec2 oy_5 = rd;
vec4 dy_5 = re;
r = min(min(bz_4.x, oy_5.y), dy_5.x);
vec2 cc_5 = rc;
vec2 ea_2 = rd;
float ce_4 = r;
rf = (abs(cc_5) - (ea_2 - vec2(ce_4)));
vec2 kg_5 = rf;
vec2 rn = rf;
float ch_5 = fgU.bevelSize;
vec4 ci_4 = re;
float kh_2 = fgU.bevelSize;
rh = (max(kg_5.x, rn.y) <= (-(ch_5) * step(ci_4.x, kh_2)));
bool nc_1 = rh;
if (nc_1) {
{
return vec2(0.0, 0.0);
}
}
vec2 ed_6 = rf;
vec2 cn_2 = rf;
vec2 co_4 = rf;
ri = (ed_6 + vec2(max(-(min(cn_2.x, co_4.y)), 0.0)));
vec2 lg_2 = ri;
vec2 _e68 = u(lg_2);
vec2 eh_3 = rc;
return (_e68 * sign(eh_3));
}
} else {
{
vec2 hn_2 = rc;
vec2 nd_1 = rd;
vec4 ne_1 = re;
float _e75 = bm(hn_2, nd_1, ne_1);
rk = _e75;
vec2 nf_1 = rc;
float ek_3 = rj;
vec2 hq_2 = rd;
vec4 qn_1 = re;
float _e83 = bm((nf_1 + vec2(ek_3, 0.0)), hq_2, qn_1);
rl = _e83;
vec2 ll_1 = rc;
float em_2 = rj;
vec2 lm_2 = rd;
vec4 qo_1 = re;
float _e91 = bm((ll_1 + vec2(0.0, em_2)), lm_2, qo_1);
rm = _e91;
float ep_4 = rl;
float ro = rm;
float ni = rk;
float er_4 = rj;
return ((vec2(ep_4, ro) - vec2(ni)) / vec2(er_4));
}
}
}
vec2 rp(vec2 rq, vec2 rs, float refractionDistance) {
vec2 rt = vec2(0.0);
vec2 ru = vec2(0.0);
float rv = 0.0;
vec2 rw = vec2(0.0);
vec2 rx = vec2(0.0);
rt = rq;
ru = rs;
rv = refractionDistance;
vec2 le_6 = rt;
vec2 by_2 = ru;
vec4 dx_6 = fgU.cornerRadii;
float bz_5 = rv;
vec2 _e16 = qw(le_6, by_2, max(dx_6, vec4(bz_5)));
rw = _e16;
vec2 dy_6 = rt;
vec2 _e18 = u(dy_6);
rx = _e18;
vec2 dz_5 = rw;
vec2 cc_6 = rx;
float cd_1 = fgU.splay;
return mix(dz_5, cc_6, vec2(cd_1));
}
void rz() {
vec2 sa = vec2(0.0);
vec2 sb = vec2(0.0);
vec2 sc = vec2(0.0);
vec2 sd = vec2(0.0);
vec2 se = vec2(0.0);
float sf = 0.0;
float sg = 0.0;
float sh = 0.0;
float si = 0.0;
float sj = 0.0;
float sk = 0.0;
float sl = 0.0;
vec2 sm = vec2(0.0);
vec2 sn = vec2(0.0);
vec2 so = vec2(0.0);
vec4 sp = vec4(0.0);
float sq = 0.0;
float sr = 0.0;
float ss = 0.0;
float st = 0.0;
vec2 su = vec2(0.0);
vec2 sv = vec2(0.0);
float sw = 0.0;
float sx = 0.0;
float sy = 0.0;
vec2 sz = vec2(0.0);
float ta = 0.0;
mat3x3 hj_3 = fgU.tileToNodeSpace;
vec2 al_3 = t;
sa = (hj_3 * vec3(al_3.x, al_3.y, 1.0)).xy;
vec2 bz_6 = fgU.nodeSpaceCenterPoint;
sb = (bz_6 * 2.0);
vec2 lf_4 = sb;
sc = (lf_4 * 0.5);
vec2 dz_6 = fgU.nodeSpaceCenterPoint;
sd = dz_6;
vec2 cd_2 = sa;
vec2 ea_3 = fgU.nodeSpaceCenterPoint;
se = (cd_2 - ea_3);
vec2 cf_5 = se;
vec2 cg_3 = sc;
float _e58 = qr(cf_5, cg_3);
sf = _e58;
float eb_5 = fgU.refractionDistance;
float oz_2 = fgU.bevelSize;
float ch_6 = fgU.bevelSize;
float ci_5 = sf;
float _e72 = pa((-(eb_5) - oz_2), -(ch_6), ci_5);
sg = _e72;
float ck_1 = sg;
float cl_2 = fgU.refractionDistance;
sh = (pow(ck_1, l) * cl_2);
float ol_1 = fgU.refractionDistance;
si = (0.999 * ol_1);
float cn_3 = sh;
float ee_3 = fgU.refractionIntensity;
float cp_2 = si;
float cq_4 = si;
sj = clamp((cn_3 * ee_3), -(cp_2), cq_4);
float eg_3 = fgU.refractionIntensity;
float qm_1 = si;
sk = ((eg_3 * k) * qm_1);
float eh_4 = fgU.bevelSize;
float lj_2 = fgU.bevelSize;
float lk_2 = sf;
float _e114 = pa((-(eh_4) - 0.0001), (-(lj_2) * 0.3), lk_2);
sl = _e114;
vec2 ek_4 = se;
vec2 ho_1 = sc;
float hp_2 = fgU.bevelSize;
float ng_1 = fgU.refractionDistance;
vec2 _e124 = rp(ek_4, ho_1, max(hp_2, ng_1));
sm = _e124;
vec2 nh_2 = sm;
float el_2 = sj;
float em_3 = sk;
float hs_3 = sl;
sn = (-(nh_2) * mix(el_2, em_3, hs_3));
vec2 ht_2 = sa;
so = ht_2;
vec2 ni_1 = so;
vec2 eq_3 = sn;
so = (ni_1 + eq_3);
float er_5 = fgU.chromaticAberration;
if ((er_5 < 0.001)) {
{
vec2 qp_1 = so;
vec4 _e142 = pq(qp_1);
sp = _e142;
}
} else {
{
vec2 hv_2 = so;
vec2 et_3 = sn;
float qq_1 = fgU.chromaticAberration;
vec4 _e148 = pu(hv_2, et_3, qq_1);
sp = _e148;
}
}
float hw_1 = fgU.lightIntensity;
sq = hw_1;
float nj_1 = fgU.bevelSize;
sr = (nj_1 * 0.5);
float ev_2 = fgU.bevelSize;
float hx_2 = fgU.bevelSize;
float ex_1 = sf;
ss = smoothstep((-(ev_2) - 0.001), (-(hx_2) * m), ex_1);
float nm_1 = fgU.lightAngle;
float tc = fgU.frameRotation;
st = ((nm_1 - tc) + h);
vec2 ez_1 = se;
vec2 fa_1 = sc;
vec4 td = fgU.cornerRadii;
vec2 _e185 = qw(ez_1, fa_1, td);
su = _e185;
float fb_2 = st;
float ia_2 = st;
sv = vec2(cos(fb_2), sin(ia_2));
vec4 te = sp;
vec4 fc_2 = sp;
vec2 tf = su;
vec2 fd_2 = sv;
float nq_1 = ss;
float tg = sq;
vec3 ns_1 = (fc_2.xyz + vec3(((smoothstep(i, 1.0, dot(tf, -(fd_2))) * nq_1) * tg)));
sp.x = ns_1.x;
sp.y = ns_1.y;
sp.z = ns_1.z;
vec4 ik_2 = sp;
vec4 fg_1 = sp;
vec2 fj_1 = su;
vec2 il_1 = sv;
float th = ss;
float fk_2 = sq;
vec3 ti = (fg_1.xyz + vec3((((smoothstep(i, 1.0, dot(fj_1, il_1)) * th) * fk_2) * j)));
sp.x = ti.x;
sp.y = ti.y;
sp.z = ti.z;
float fr_1 = fgU.refractionDistance;
sw = fr_1;
float tj = sw;
float tk = fgU.bevelSize;
float tl = sf;
float _e248 = pa(-(tj), (-(tk) + 0.0001), tl);
sx = pow(_e248, 2.0);
vec2 tm = sm;
vec2 fx_1 = sv;
sy = dot(tm, fx_1);
vec4 tn = sp;
vec4 to = sp;
float fz_1 = sy;
float tp = sx;
float iu_1 = sq;
vec3 gd_2 = (to.xyz + vec3((((fz_1 * tp) * n) * iu_1)));
sp.x = gd_2.x;
sp.y = gd_2.y;
sp.z = gd_2.z;
int gh_1 = fgU.directComposite;
if ((gh_1 == 1)) {
{
vec4 tq = sp;
vec4 iw_1 = fgU.directCompositeBackgroundColor;
vec4 tr = sp;
sp = (tq + (iw_1 * (1.0 - tr.w)));
int ts = fgU.textureMaskDirectComposite;
if ((ts == 1)) {
{
vec2 ja_1 = t;
float tt = fgU.maskTextureSize;
float tu = fgU.maskTextureSize;
sz = ((floor((ja_1 * tt)) + vec2(0.5)) / vec2(tu));
vec2 jd_1 = sz;
vec4 tv = texture(fgTex1, vec2(jd_1));
ta = tv.w;
float tw = ta;
if ((tw == 0.0)) {
{
discard;
}
}
}
} else {
float tx = sf;
if ((tx > 0.0)) {
{
discard;
}
}
}
}
}
vec4 ty = sp;
fig_FragColor = ty;
return;
}
void main() {
if (texture(fgMask, _vs2fs_location0).w == 0.0) { discard; }
vec2 tz = _vs2fs_location0;
t = tz;
rz();
vec4 ea_4 = fig_FragColor;
c _tmp_return = c(ea_4);
_fs2p_location0 = _tmp_return.fig_FragColor;
return;
}
""";
}
