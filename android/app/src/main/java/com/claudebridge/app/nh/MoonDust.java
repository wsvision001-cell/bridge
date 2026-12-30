package com.claudebridge.app.nh;

import android.content.Context;
import android.opengl.GLES30;
import android.provider.Settings;
import android.util.Log;
import android.view.MotionEvent;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentLinkedQueue;

import static com.claudebridge.app.nh.MoonDust.Sh.*;

/**
 * Native port of the "moondust" live wallpaper (web/public/wallpaper/moondust.js, WebGL2) to OpenGL ES 3.0.
 *
 * Everything below mirrors the JS engine section by section (same names where possible): palette keys,
 * interruptible Hermite tweens, seam lights and the crossing pulse, reference ("film") camera + live camera with
 * sway / parallax, water layout, particle seeds, the 64^3 noise volume, the screen-space fluid, the full render
 * pass order (film -> volumetric -> film EMA -> fluid -> light volume (+home view) -> medium -> dots (-> halo) ->
 * trail -> bloom -> final), and the frame pacing (60/30 caps of the touch tier, idle vsync skipping = napDelay,
 * settle-before-input, automatic resolution drop). Shaders are in the nested class {@link Sh} (generated, verbatim).
 *
 * Host-facing differences from the web page: no iframe / boot intro / hostPaused (the shell just stops calling
 * frame()); the final pass renders into an offscreen RGBA8 texture instead of the canvas.
 *
 * Threading: init / resize-apply / frame / texture* / release run on the GL thread. All input methods
 * (setTheme, setSky, pointer, parallax, setParallax, tune, resize) may be called from any thread: they are queued
 * with a timestamp and applied at the start of the next frame(), after integrating the vsyncs that elapsed before
 * the input (the web's settle()). Source files are ASCII-only on purpose (javac default encoding here is GBK).
 */
public final class MoonDust {
  private static final String TAG = "MoonDust";

  // ---------------------------------------------------------------- constants (moondust.js "engine" section)
  private static final double[] BUDGET = {2.4e6, 6.6e6, 9.5e6};
  private static final int[] NTIER = {65536, 262144, 524288};
  private static final double OS = 1.2;
  private static final double CAM_PX0 = 0.045, CAM_PY0 = 0.011, CAM_SX = 0.02, CAM_SY = 0.003, CAM_DOLLY = 0.012;
  private double camPx = CAM_PX0, camPy = CAM_PY0;          // CAMV.px / CAMV.py (scaled by TUNE.camX / camY)
  private static final double BEAM_DUST = 0.2;
  private static final double AMP_MAX = 1 / 0.55;
  private static final double FAN_AMT = 1.1, FAN_DUST = 0.24, SHAFT_AMT = 5.0;
  private static final int FL_SIM = 128, FL_ITERS = 10;
  private static final double FL_CURL = 1.5, FL_VEL_DISS = 0.965, FL_PRES_DISS = 0.6, FL_RADIUS = 0.25, FL_FORCE = 0.125;
  // K_DEF
  private final double kSize = 1, kDensity = 1, kFlow = 1, kStir = 1, kCaus = 1, kTrail = 0.9, kLight = 1, kDof = 1;
  private static final double[] KIND_SHARE = {0.34, 0.16, 0.10, 0.25, 0.15};
  private static final int NOISE_UNIT = 15;
  private static final int MAX_PTS = 5;
  private static final int COMPLETION_STATUS_KHR = 0x91B1;

  private static final String[] TUNE_KEYS = {
    "diffSpd", "diffLen", "diffAxial", "waterFlow",
    "swirl", "swirlScale", "swirlSpd", "dustLit",
    "tyn", "halo", "core", "beam", "beamLen", "beamSpread",
    "mistFlow", "mistContrast", "mistScale",
    "lightChroma", "nSteps",
    "glitter", "sparkle", "causMod", "glint", "dotHalo", "wave",
    "calm", "filmEma", "filmLin",
    "relight", "mEps", "mMax",
    "corK", "corMax", "corSide", "corDust",
    "glowDepth", "flatNear", "inLife", "inTravel",
    "camX", "camY",
  };
  private static final double[] TUNE_DEF = {
    1, 4.2, 0.2, 0.16,
    0.32, 4.6, 1.3, 1,
    0.40, 1, 0.3, 1, 6.0, 0.22,
    0.9, 0.95, 3.0,
    0.004, 40,
    1, 1, 1, 1, 1, 1,
    1, 0.1, 1,
    1.4, 0.004, 5,
    11, 0.6, 1, 1,
    1, 1, 0.02, 0.3,
    1.6, 1.5,
  };
  private final HashMap<String, Double> tune = new HashMap<>();
  private double T(String k) { return tune.get(k); }

  // ---------------------------------------------------------------- palette (KEYS, linear space)
  private static final int ZEN = 0, MID = 1, HOR = 2, GLOW = 3, FOG = 4, WATER = 5, RIDGE = 6, CL = 7, CS = 8, SUN = 9;
  private static final int SUNI = 0, STARS = 1, FOGDEN = 2, AMB = 3, CLOUD = 4, SHAFTS = 5, CAUS = 6, BLOOM = 7, VIG = 8, GLOWAMT = 9;
  private static final double[] KEY_T = {0.00, 0.28, 0.50, 0.74, 1.00};
  private static final String[][] KEY_HEX = {
    {"#9aacba", "#c4ccd1", "#e4e2dc", "#1c1813", "#dddbd5", "#6f7c86", "#a9b1b8", "#f5f4f0", "#c4cbd0", "#fff4e6"},
    {"#93a2b4", "#c7c7cb", "#e8dbd2", "#4a3226", "#ddd4cd", "#5d6872", "#a19fa6", "#f6e1d5", "#b8b7c0", "#ffe2c6"},
    {"#4b5571", "#8a8399", "#c4a2a5", "#7a4a46", "#8f8392", "#2d333f", "#6b6476", "#deaeab", "#5d5a6e", "#ffbaa0"},
    {"#162036", "#27304a", "#434c67", "#2a2536", "#252b3d", "#121722", "#232839", "#41455d", "#1b2032", "#c89a9c"},
    {"#04060a", "#070a11", "#0e131c", "#0a0c12", "#0b0f16", "#05070b", "#090c12", "#12161f", "#07090e", "#000000"},
  };
  //                                       sunI  stars  fogDen  amb   cloud shafts caus  bloom vig   glowAmt
  private static final double[][] KEY_NUM = {
    {1.4, 0, 0.0050, 1.00, 0.30, 0.52, 0.42, 0.09, 0.10, 0},
    {1.55, 0, 0.0056, 0.86, 0.42, 0.30, 0.30, 0.14, 0.12, 0},
    {0.75, 0.04, 0.0062, 0.50, 0.55, 0.22, 0.10, 0.26, 0.16, 0.6},
    {0.0, 0.50, 0.0060, 0.30, 0.35, 0.0, 0.0, 0.46, 0.20, 0.9},
    {0.0, 1.00, 0.0058, 0.20, 0.22, 0.0, 0.0, 0.58, 0.24, 1.0},
  };
  private static final double[][][] KEY_COL = new double[5][10][];
  static { for (int i = 0; i < 5; i++) for (int c = 0; c < 10; c++) KEY_COL[i][c] = hex(KEY_HEX[i][c]); }
  private static final double[] SEAM_COL;
  static { double[] s = hex("#f3eee4"); SEAM_COL = new double[]{s[0] * 2.1, s[1] * 2.1, s[2] * 2.1}; }

  private static final class Pal { final double[][] col = new double[10][3]; final double[] num = new double[10]; }
  private final Pal pal = new Pal();
  private void palette(double t) {
    int i = 0;
    while (i < KEY_T.length - 2 && t > KEY_T[i + 1]) i++;
    double u = sstep(KEY_T[i], KEY_T[i + 1], t);
    for (int c = 0; c < 10; c++) for (int k = 0; k < 3; k++) pal.col[c][k] = lerp(KEY_COL[i][c][k], KEY_COL[i + 1][c][k], u);
    for (int k = 0; k < 10; k++) pal.num[k] = lerp(KEY_NUM[i][k], KEY_NUM[i + 1][k], u);
  }

  // ---------------------------------------------------------------- math
  private static double clamp(double x, double a, double b) { return Math.min(b, Math.max(a, x)); }
  private static double lerp(double a, double b, double t) { return a + (b - a) * t; }
  private static double sstep(double a, double b, double x) { double t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); }
  private static double[] v3(double x, double y, double z) { return new double[]{x, y, z}; }
  private static double[] sub(double[] a, double[] b) { return v3(a[0] - b[0], a[1] - b[1], a[2] - b[2]); }
  private static double[] add(double[] a, double[] b) { return v3(a[0] + b[0], a[1] + b[1], a[2] + b[2]); }
  private static double[] mul(double[] a, double s) { return v3(a[0] * s, a[1] * s, a[2] * s); }
  private static double dot(double[] a, double[] b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
  private static double[] cross(double[] a, double[] b) { return v3(a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]); }
  private static double[] norm(double[] a) {
    double l = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]);
    if (!(l > 0)) l = 1;
    return v3(a[0] / l, a[1] / l, a[2] / l);
  }
  private static final double[] UP = {0, 1, 0};
  private static double[] hex(String h) {
    int n = Integer.parseInt(h.substring(1), 16);
    int[] c = {(n >> 16) & 255, (n >> 8) & 255, n & 255};
    double[] o = new double[3];
    for (int i = 0; i < 3; i++) { double v = c[i] / 255.0; o[i] = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }
    return o;
  }
  private static double[] perspective(double fovY, double aspect, double n, double f) {
    double t = 1 / Math.tan(fovY / 2);
    return new double[]{t / aspect, 0, 0, 0, 0, t, 0, 0, 0, 0, (f + n) / (n - f), -1, 0, 0, 2 * f * n / (n - f), 0};
  }
  private static double[] mat4mul(double[] a, double[] b) {
    double[] o = new double[16];
    for (int c = 0; c < 4; c++) for (int r = 0; r < 4; r++) {
      double s = 0; for (int k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; o[c * 4 + r] = s;
    }
    return o;
  }
  private static float[] f32(double[] a) { float[] o = new float[a.length]; for (int i = 0; i < a.length; i++) o[i] = (float) a[i]; return o; }
  private static double luminance(double[] c) { return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; }
  private static double nowMs() { return System.nanoTime() / 1e6; }

  /** The JS mulberry-style PRNG (Math.imul semantics == Java int multiply). */
  private static final class Rng {
    int s;
    Rng(int seed) { s = seed; }
    double next() {
      s = s + 0x6D2B79F5;
      int t = (s ^ (s >>> 15)) * (1 | s);
      t = (t + ((t ^ (t >>> 7)) * (61 | t))) ^ t;
      return ((t ^ (t >>> 14)) & 0xFFFFFFFFL) / 4294967296.0;
    }
  }

  // ---------------------------------------------------------------- interruptible tween (cubic Hermite)
  private static final class Param {
    double v, vel;
    private double aFrom, aV0, aTo, aDur, aDelay, aT;
    private boolean anim;
    Param(double v) { this.v = v; }
    void set(double x) { v = x; vel = 0; anim = false; }
    boolean moving() { return anim; }
    void to(double target, double dur, double delay) {
      if (Math.abs(target - v) < 1e-4 && !anim) { v = target; return; }
      boolean mv = Math.abs(vel) > 1e-3;
      double span = Math.abs(target - v);
      aFrom = v; aV0 = vel; aTo = target; aDur = Math.max(0.25, dur * Math.max(0.4, span)); aDelay = mv ? 0 : delay; aT = 0; anim = true;
    }
    void update(double dt) {
      if (!anim) { vel = 0; return; }
      aT += dt;
      if (aT < aDelay) { vel = 0; return; }
      double u = (aT - aDelay) / aDur;
      if (u >= 1) { v = aTo; vel = 0; anim = false; return; }
      double u2 = u * u, u3 = u2 * u, m0 = aV0 * aDur;
      v = (2 * u3 - 3 * u2 + 1) * aFrom + (u3 - 2 * u2 + u) * m0 + (-2 * u3 + 3 * u2) * aTo;
      vel = ((6 * u2 - 6 * u) * aFrom + (3 * u2 - 4 * u + 1) * m0 + (-6 * u2 + 6 * u) * aTo) / aDur;
    }
  }

  // ---------------------------------------------------------------- GL objects
  private static final class Prog { int p, vs, fs; String label, vsSrc, fsSrc; final HashMap<String, Integer> U = new HashMap<>(); }
  private static final class RT { int w, h, tex, aux, fb, rb; }
  private static final class Pair { RT read, write; void swap() { RT t = read; read = write; write = t; } }
  private static final class RTs {
    RT ref, volA, volB, dots, lightA, lightB, lightR, homeA, homeB, homeR;
    Pair refS, med, trail, lightH, homeH;
    RT[] bloom = new RT[6];
    boolean refFresh = true, lightFresh = true, homeFresh = true;
  }
  private static final class Fluid { int w, h; Pair vel, pres; RT div, curl; double until; }
  private static final class Cam { double fovY, tanX, tanY, D, lat, elDay, az; double[] pos, aim; }
  private static final class Live { double[] pos, f, r, u; }
  private static final class Wat { double lo, hi, split, far, pad, mA, mBfar, mBfoot, kFar, kFoot; double[] fh; }
  private static final class Stir { double x, y, last; boolean inside, gone; double[] prev; }
  private static final class Pulse { double theta = 10, amp = 0; }

  // ---------------------------------------------------------------- engine state
  private final Context ctx;
  private boolean HDR, PAR, reduced;
  private final boolean coarse = true;   // phone = (pointer: coarse)
  private Prog pMain, pVol, pBlur, pPre, pDown, pUp, pFinal, pDot, pMedblur, pTrail, pLight, pAcc, pRefs;
  private Prog fAdvect, fSplat, fCurl, fVort, fDiv, fClear, fPres, fGrad;
  private Prog[] allProgs;
  private Prog cur;
  private int texUnit;
  private int quadVao, quadBuf, ptVao, ptBuf, noiseTex;
  private int ptN, ptN0, ptNFar, ptKeyN = -1, ptKeyFar = -1, ptKeyTotal = -1;
  private volatile byte[] noiseData;
  private Thread noiseThread;
  private boolean progsReady, noiseUploaded, running, failed;
  private volatile boolean ready, darkNow;
  private boolean rendered;
  private boolean bootShow = false;
  private int errLogs = 0;

  // S
  private static final int MODE_LIGHT = 0, MODE_DARK = 1, MODE_SCRUB = 2, MODE_SKY = 3;
  private int mode = MODE_LIGHT;
  private final Param tSun = new Param(0), L = new Param(0);
  private boolean dirUp = true, slow = false, parallaxOn = true, eco = true, still = false, raw = false, fixedRes = false;
  private double amp = 1;
  private final int quality = 1;
  private final boolean lite = coarse;
  private double ptrX, ptrY, ptrVx, ptrVy, ptrTx, ptrTy, ptrLast = -1e9;
  private double stirLast = -1e9;
  private final LinkedHashMap<Integer, Stir> stirPts = new LinkedHashMap<>();
  private double nightClock = 0;
  private final Pulse pulse = new Pulse();
  private double flash = 1, intro;
  private double simTime = 20 + Math.random() * 300;
  private boolean wasDark = false;
  private int thermal;
  private boolean morphing;

  // size
  private int physW, physH;
  private double dprIn = 1;
  private boolean sizeDirty, forceDraw;
  private int W, H;
  private RTs RT;
  private RT finalRT;
  // Backstop for an all-black wallpaper (see selfCheck): 1x1 probe target, async read-back buffer, pending fence
  private int chkProg, chkLoc = -1, chkPbo, chkZero, heals;
  private RT chkRT;
  private long chkFence;
  private double chkNext;
  private boolean chkOff;
  private double cssW = 1, cssH = 1, renderScale = 1, sizeCss = 1, dynK = 1;
  private Cam CAM;
  private Wat WAT;
  private Fluid FLD;
  private int filmAge = 1000000000, lightAge = 1000000000, medAge = 1000000000;
  private double[] vptSun, vptPulse, vptPulse2;

  // frame pacing
  private boolean need = true, footOn = false;
  private double lastNow, lastRender = 0, bootT = 0;
  private boolean hasRendered = false;
  private int slowN = 0, perfN = 0, skipPerf = 60;
  private double frameNo = 0;
  private double vsync = 1000.0 / 60;
  private volatile boolean napped = false;
  private double napSpan = 0;
  private boolean chain = false, rBusy = false;
  private final double[] vsyncWin = new double[9];
  private int vsyncN = 0;
  private volatile long lastRet = 0;

  // per-frame values shared by several passes ("common")
  private double cTime, cSeamSum, cFogDen, cCorK, cCorMax;
  private double[] cSunDir = new double[3], cSunCol = new double[3];
  private final float[] cSeam = new float[16];

  // inputs
  private static final class Item { final double t; final Runnable r; Item(double t, Runnable r) { this.t = t; this.r = r; } }
  private final ConcurrentLinkedQueue<Item> inbox = new ConcurrentLinkedQueue<>();
  private double evT;   // timestamp of the input being applied (web: performance.now() inside the handler)
  private volatile Runnable wake;
  private volatile ThemeCross themeCross;

  /** Called (on the GL thread, inside frame()) when the sky passes the middle; the web host swaps icon themes then. */
  public interface ThemeCross { void onCross(boolean dark); }

  // ================================================================ public API
  public MoonDust(Context ctx) {
    this.ctx = ctx;
    for (int i = 0; i < TUNE_KEYS.length; i++) tune.put(TUNE_KEYS[i], TUNE_DEF[i]);
    camSync();
    boolean red = false;
    try { red = Settings.Global.getFloat(ctx.getContentResolver(), Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f; } catch (Throwable ignored) {}
    reduced = red;   // prefers-reduced-motion <-> "remove animations"
    intro = reduced ? 1 : 0;
    // the noise volume is pure CPU work (~1.5M value-noise lookups): build it off the GL thread
    noiseThread = new Thread(() -> noiseData = noiseVolume(64), "MoonDust-noise");
    noiseThread.setPriority(Thread.NORM_PRIORITY - 1);
    noiseThread.start();
  }

  /** GL thread, ES 3.0 context current: start compiling shaders, create static resources. */
  public void init() {
    String ext = GLES30.glGetString(GLES30.GL_EXTENSIONS);
    if (ext == null) ext = "";
    String ver = GLES30.glGetString(GLES30.GL_VERSION);
    boolean es32 = ver != null && ver.contains("OpenGL ES 3.2");
    HDR = (ext.contains("GL_EXT_color_buffer_float") || ext.contains("GL_EXT_color_buffer_half_float") || es32) && probeHalfFloat();
    PAR = ext.contains("GL_KHR_parallel_shader_compile");

    pMain = begin(VS_QUAD, FS_MAIN, "main"); pVol = begin(VS_QUAD, FS_VOL, "vol"); pBlur = begin(VS_QUAD, FS_BLUR, "blur"); pPre = begin(VS_QUAD, FS_PRE, "pre");
    pDown = begin(VS_QUAD, FS_DOWN, "down"); pUp = begin(VS_QUAD, FS_UP, "up"); pFinal = begin(VS_QUAD, FS_FINAL, "final"); pDot = begin(VS_DOT, FS_DOT, "dots");
    pMedblur = begin(VS_QUAD, FS_MEDBLUR, "medblur"); pTrail = begin(VS_QUAD, FS_TRAIL, "trail"); pLight = begin(VS_QUAD, FS_LIGHT, "light");
    pAcc = begin(VS_QUAD, FS_ACC, "acc"); pRefs = begin(VS_QUAD, FS_REFS, "refs");
    if (HDR) {
      fAdvect = begin(VS_FLUID, FS_FL_ADVECT, "fluid.advect"); fSplat = begin(VS_FLUID, FS_FL_SPLAT, "fluid.splat"); fCurl = begin(VS_FLUID, FS_FL_CURL, "fluid.curl");
      fVort = begin(VS_FLUID, FS_FL_VORT, "fluid.vorticity"); fDiv = begin(VS_FLUID, FS_FL_DIV, "fluid.divergence"); fClear = begin(VS_FLUID, FS_FL_CLEAR, "fluid.clear");
      fPres = begin(VS_FLUID, FS_FL_PRES, "fluid.pressure"); fGrad = begin(VS_FLUID, FS_FL_GRAD, "fluid.gradient");
      allProgs = new Prog[]{pMain, pVol, pBlur, pPre, pDown, pUp, pFinal, pDot, pMedblur, pTrail, pLight, pAcc, pRefs, fAdvect, fSplat, fCurl, fVort, fDiv, fClear, fPres, fGrad};
    } else {
      allProgs = new Prog[]{pMain, pVol, pBlur, pPre, pDown, pUp, pFinal, pDot, pMedblur, pTrail, pLight, pAcc, pRefs};
    }

    int[] id = new int[1];
    // full-screen triangle
    GLES30.glGenVertexArrays(1, id, 0); quadVao = id[0];
    GLES30.glBindVertexArray(quadVao);
    GLES30.glGenBuffers(1, id, 0); quadBuf = id[0];
    GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, quadBuf);
    FloatBuffer q = floats(new float[]{-1, -1, 3, -1, -1, 3});
    GLES30.glBufferData(GLES30.GL_ARRAY_BUFFER, 6 * 4, q, GLES30.GL_STATIC_DRAW);
    GLES30.glEnableVertexAttribArray(0);
    GLES30.glVertexAttribPointer(0, 2, GLES30.GL_FLOAT, false, 0, 0);
    // particles: 9 floats each (aSeed x4, aRnd x4, aKind)
    GLES30.glGenVertexArrays(1, id, 0); ptVao = id[0];
    GLES30.glGenBuffers(1, id, 0); ptBuf = id[0];
    GLES30.glBindVertexArray(ptVao);
    GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, ptBuf);
    GLES30.glEnableVertexAttribArray(0); GLES30.glVertexAttribPointer(0, 4, GLES30.GL_FLOAT, false, 36, 0);
    GLES30.glEnableVertexAttribArray(1); GLES30.glVertexAttribPointer(1, 4, GLES30.GL_FLOAT, false, 36, 16);
    GLES30.glEnableVertexAttribArray(2); GLES30.glVertexAttribPointer(2, 1, GLES30.GL_FLOAT, false, 36, 32);
    GLES30.glBindVertexArray(0);
    GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, 0);

    if (!PAR) tryFinishPrograms();
  }

  /** Physical pixel size of the view and its device pixel ratio (CSS px = physical px / dpr). */
  public void resize(int w, int h, float dpr) {
    post(() -> {
      if (w < 2 || h < 2) return;   // hidden (0x0): keep everything as is, like the web ResizeObserver guard
      if (w == physW && h == physH && dpr == dprIn) return;
      physW = w; physH = h; dprIn = dpr > 0 ? dpr : 1;
      sizeDirty = true;
    });
  }

  /** Light / dark. animate = play the dusk / dawn (about 3 s); false = jump there (web: setTheme(m, {instant})). */
  public void setTheme(boolean dark, boolean animate) { post(() -> setThemeNow(dark, !animate)); }

  /** "Follow the clock" sky position t (0 day .. 1 night), up = dusk direction (web default). */
  public void setSky(float t, boolean instant) { setSky(t, true, instant); }

  /** Same as web setSky(t, {up, instant}); up = false only during dawn (lib/dayClock.js skyAt().up). */
  public void setSky(float t, boolean up, boolean instant) { post(() -> setSkyNow(t, up, instant)); }

  /** Debug: freeze at day/night progress t (web scrub / ?t=). */
  public void scrub(float t) { post(() -> scrubNow(t)); }

  /**
   * Touch input stirring the fluid (single pointer, physical px). The web stirs with every finger separately;
   * prefer {@link #pointer(MotionEvent)} or {@link #pointer(int, int, float, float)} for multi-touch.
   */
  public void pointer(int action, float x, float y) { pointer(action, 0, x, y); }

  /** One pointer of a touch: action = MotionEvent action (masked or not), id = pointer id, physical px. */
  public void pointer(int action, int id, float x, float y) {
    int a = action & MotionEvent.ACTION_MASK;
    if (a == MotionEvent.ACTION_UP || a == MotionEvent.ACTION_POINTER_UP) post(() -> lift(id));
    else if (a == MotionEvent.ACTION_CANCEL) post(this::liftAll);
    else if (a == MotionEvent.ACTION_DOWN || a == MotionEvent.ACTION_POINTER_DOWN || a == MotionEvent.ACTION_MOVE) post(() -> put(id, x, y));
  }

  /** Convenience: feed a whole MotionEvent (call on the thread that owns the event). All fingers stir separately. */
  public void pointer(MotionEvent e) {
    int a = e.getActionMasked();
    if (a == MotionEvent.ACTION_CANCEL || a == MotionEvent.ACTION_UP) {
      int id = e.getPointerId(e.getActionIndex());
      post(() -> { lift(id); liftAll(); });
      return;
    }
    if (a == MotionEvent.ACTION_POINTER_UP) { int id = e.getPointerId(e.getActionIndex()); post(() -> lift(id)); return; }
    if (a == MotionEvent.ACTION_DOWN || a == MotionEvent.ACTION_POINTER_DOWN) {
      int i = e.getActionIndex(); int id = e.getPointerId(i); float x = e.getX(i), y = e.getY(i);
      post(() -> put(id, x, y));
      return;
    }
    if (a == MotionEvent.ACTION_MOVE) {
      int n = e.getPointerCount();
      int[] ids = new int[n]; float[] xs = new float[n], ys = new float[n];
      for (int i = 0; i < n; i++) { ids[i] = e.getPointerId(i); xs[i] = e.getX(i); ys[i] = e.getY(i); }
      post(() -> { for (int i = 0; i < n; i++) put(ids[i], xs[i], ys[i]); });
    }
  }

  /** Parallax input, -1..1 each (web tilt(x, y); lib/tilt.js computes it from the gyroscope on phones). */
  public void parallax(float x, float y) { post(() -> tilt(x, y)); }

  /**
   * Parallax switch and amplitude (web dualWallpaper.setParallax(on, amp)). amp is the wallpaper-side value, i.e.
   * the settings slider (0..1, default 0.55) divided by 0.55. Default here: on, amp 1 (what an untouched install shows).
   */
  public void setParallax(boolean on, float a) {
    post(() -> {
      parallaxOn = on;
      amp = clamp(Float.isNaN(a) ? 0 : a, 0, 2);
      if (!on) { ptrTx = 0; ptrTy = 0; }
      ptrLast = evT;
    });
  }

  /** Wallpaper tuning (web dualWallpaper.tune(o); keys = TUNE_DEF in moondust.js / wallpaperTune/schema.js). */
  public void tune(Map<String, ? extends Number> o) {
    if (o == null) return;
    HashMap<String, Double> copy = new HashMap<>();
    for (Map.Entry<String, ? extends Number> e : o.entrySet()) if (e.getValue() != null) copy.put(e.getKey(), e.getValue().doubleValue());
    post(() -> {
      applyTune(copy);
      if (camSync() && running) { doResize(); frameCamera(); }
      if (RT != null) { RT.lightFresh = true; RT.homeFresh = true; }
      need = true;
    });
  }

  /** Called on the GL thread when the sky crosses the middle (web window.onthemecross). */
  public void setThemeCrossListener(ThemeCross l) { themeCross = l; }

  /**
   * Called (on the calling thread of the input) when an input arrives while frame() asked to sleep (returned
   * &gt; 0 or -1): the shell should schedule frame() on the next vsync (web kick()).
   */
  public void setWakeListener(Runnable r) { wake = r; }

  /** Has the sky passed the middle (web dualWallpaper.dark). */
  public boolean dark() { return darkNow; }

  /** Page background before the first frame (web BG: light #d3d4d2, dark #06080d), ARGB. */
  public int backgroundColor() { return mode == MODE_DARK || (mode != MODE_LIGHT && darkNow) ? 0xFF06080D : 0xFFD3D4D2; }

  /**
   * Render one frame into the offscreen texture. Returns ms to wait before the next call (0 = next vsync,
   * -1 = nothing to do until an input / resize arrives). True when the call actually produced a new image:
   * see {@link #rendered()} (frames skipped by the 30 fps idle cap return without drawing).
   */
  public long frame(long frameTimeNanos) {
    long r = frameImpl(frameTimeNanos / 1e6);
    lastRet = r;
    return r;
  }

  /** Did the last frame() call draw a new image into texture()? */
  public boolean rendered() { return rendered; }

  /** Final image (display-referred sRGB values in a plain RGBA8 texture, LINEAR filtered), texW() x texH(). */
  public int texture() { return finalRT != null ? finalRT.tex : 0; }
  public int texW() { return W; }
  public int texH() { return H; }

  /** False until the first frame has been drawn (the web canvas then fades in over .7 s). */
  public boolean ready() { return ready; }

  /**
   * The web page skips its own entrance when it is mounted during the app's boot intro (bootShow): particles do not
   * grow in over 2.4 s and the exposure does not ramp 0.86 -> 1 over 1.4 s. Call this before the first frame to get
   * that behaviour (e.g. when the shell shows the wallpaper behind its own boot animation); otherwise the native
   * view behaves like the page mounted after boot.
   */
  public void skipIntro() { post(() -> { intro = 1; bootShow = true; }); }

  public void release() {
    try { if (noiseThread != null) noiseThread.interrupt(); } catch (Throwable ignored) {}
    if (allProgs != null) for (Prog p : allProgs) if (p != null) { GLES30.glDeleteProgram(p.p); GLES30.glDeleteShader(p.vs); GLES30.glDeleteShader(p.fs); }
    allProgs = null;
    freeAllRT();
    freeFluid();
    freeRT(finalRT); finalRT = null;
    checkRelease();
    int[] a = {quadVao, ptVao};
    GLES30.glDeleteVertexArrays(2, a, 0);
    int[] b = {quadBuf, ptBuf};
    GLES30.glDeleteBuffers(2, b, 0);
    if (noiseTex != 0) { int[] t = {noiseTex}; GLES30.glDeleteTextures(1, t, 0); noiseTex = 0; }
    running = false; ready = false; progsReady = false; noiseUploaded = false;
    ptKeyN = ptKeyFar = ptKeyTotal = -1;
  }

  // ================================================================ inputs (applied on the GL thread)
  private void post(Runnable r) {
    inbox.add(new Item(nowMs(), r));
    Runnable w = wake;
    if (w != null && (napped || lastRet != 0)) w.run();
  }
  // web settle(): integrate the vsyncs that went by (with the old state) before applying an input made at time t
  private void settleTo(double t) {
    if (!napped || !running) return;
    double v = vsync;
    int k = (int) Math.floor((t - lastNow) / v);
    if (k <= 0 || t - lastNow > napSpan + 1.5 * v) return;
    for (int i = 0; i < k; i++) step(v);
    lastNow += k * v; napSpan -= k * v;
  }
  private void drainInputs() {
    Item it;
    while ((it = inbox.poll()) != null) {
      settleTo(it.t);
      evT = it.t;
      try { it.r.run(); } catch (Throwable e) { Log.w(TAG, "input", e); }
    }
  }
  private void tilt(double x, double y) {
    x = clamp(Double.isNaN(x) ? 0 : x, -1.2, 1.2); y = clamp(Double.isNaN(y) ? 0 : y, -1.2, 1.2);
    if (Math.abs(x - ptrTx) > 0.004 || Math.abs(y - ptrTy) > 0.004) ptrLast = evT;
    ptrTx = x; ptrTy = y;
  }
  private void put(int id, float px, float py) {
    Stir q = stirPts.get(id);
    if (q == null || q.gone) {
      if (q == null && stirPts.size() >= MAX_PTS) return;
      q = new Stir(); stirPts.put(id, q);
    }
    double now = evT;
    q.x = px / dprIn; q.y = py / dprIn; q.last = now; stirLast = now;
    q.inside = q.x >= 0 && q.y >= 0 && q.x <= cssW && q.y <= cssH;
  }
  private void lift(int id) { Stir q = stirPts.get(id); if (q != null) q.gone = true; }
  private void liftAll() { for (Stir q : stirPts.values()) q.gone = true; }

  private void setThemeNow(boolean toDark, boolean instant) {
    mode = toDark ? MODE_DARK : MODE_LIGHT;
    dirUp = toDark;
    if (instant) { tSun.set(toDark ? 1 : 0); L.set(toDark ? 1 : 0); wasDark = toDark; darkNow = toDark; need = true; return; }
    double D = 0.45;
    if (toDark) {
      tSun.to(1, reduced ? D : 2.9, 0);
      L.to(1, reduced ? D : 1.7, reduced ? 0 : 1.05);
    } else {
      tSun.to(0, reduced ? D : 2.7, 0);
      L.to(0, reduced ? D : 1.0, reduced ? 0 : 0.5);
    }
  }
  private void scrubNow(double t) {
    mode = MODE_SCRUB; t = clamp(t, 0, 1);
    tSun.set(t); L.set(sstep(0.38, 0.92, t)); dirUp = true; wasDark = t > 0.5; darkNow = wasDark; need = true;
  }
  private void setSkyNow(double t, boolean up, boolean instant) {
    t = clamp(Double.isNaN(t) ? 0 : t, 0, 1);
    double Lt = up ? sstep(0.38, 0.92, t) : sstep(0.5, 0.8, t);
    mode = MODE_SKY; dirUp = up;
    boolean far = Math.abs(t - tSun.v) > 0.03 || Math.abs(Lt - L.v) > 0.06;
    if (instant || !far) { tSun.set(t); L.set(Lt); if (instant) { wasDark = t > 0.5; darkNow = wasDark; } need = true; return; }
    tSun.to(t, reduced ? 0.45 : 2.9, 0);
    L.to(Lt, reduced ? 0.45 : 1.7, 0);
  }
  private void applyTune(Map<String, Double> o) {
    for (String k : TUNE_KEYS) {
      Double v = o.get(k);
      if (v == null || v.isNaN() || v.isInfinite()) continue;
      tune.put(k, k.equals("nSteps") ? clamp(Math.round(v), 4, 64) : v);
    }
  }
  private boolean camSync() {
    double px = CAM_PX0 * clamp(T("camX"), 0, 3), py = CAM_PY0 * clamp(T("camY"), 0, 3);
    if (px == camPx && py == camPy) return false;
    camPx = px; camPy = py;
    return true;
  }

  // ================================================================ shaders / resources
  private Prog begin(String vsSrc, String fsSrc, String label) {
    Prog pr = new Prog();
    pr.label = label; pr.vsSrc = vsSrc; pr.fsSrc = fsSrc;
    pr.vs = GLES30.glCreateShader(GLES30.GL_VERTEX_SHADER);
    GLES30.glShaderSource(pr.vs, vsSrc); GLES30.glCompileShader(pr.vs);
    pr.fs = GLES30.glCreateShader(GLES30.GL_FRAGMENT_SHADER);
    GLES30.glShaderSource(pr.fs, fsSrc); GLES30.glCompileShader(pr.fs);
    pr.p = GLES30.glCreateProgram();
    GLES30.glAttachShader(pr.p, pr.vs); GLES30.glAttachShader(pr.p, pr.fs);
    GLES30.glBindAttribLocation(pr.p, 0, "aPos"); GLES30.glBindAttribLocation(pr.p, 0, "aSeed");
    GLES30.glBindAttribLocation(pr.p, 1, "aRnd"); GLES30.glBindAttribLocation(pr.p, 2, "aKind");
    GLES30.glLinkProgram(pr.p);
    return pr;
  }
  private void finish(Prog pr) {
    int[] st = new int[1];
    GLES30.glGetProgramiv(pr.p, GLES30.GL_LINK_STATUS, st, 0);
    if (st[0] == 0) {
      StringBuilder msg = new StringBuilder(pr.label + " link failed\n" + GLES30.glGetProgramInfoLog(pr.p));
      for (int k = 0; k < 2; k++) {
        int s = k == 0 ? pr.vs : pr.fs;
        GLES30.glGetShaderiv(s, GLES30.GL_COMPILE_STATUS, st, 0);
        if (st[0] != 0) continue;
        msg.append('\n').append(pr.label).append(k == 0 ? ".vs\n" : ".fs\n").append(GLES30.glGetShaderInfoLog(s));
      }
      throw new RuntimeException(msg.toString());
    }
    GLES30.glGetProgramiv(pr.p, GLES30.GL_ACTIVE_UNIFORMS, st, 0);
    int n = st[0];
    int[] size = new int[1], type = new int[1];
    for (int i = 0; i < n; i++) {
      String name = GLES30.glGetActiveUniform(pr.p, i, size, 0, type, 0);
      if (name == null) continue;
      int loc = GLES30.glGetUniformLocation(pr.p, name);
      if (name.endsWith("[0]")) name = name.substring(0, name.length() - 3);
      pr.U.put(name, loc);
    }
  }
  // web: wait for KHR_parallel_shader_compile to report completion, then check / reflect every program
  private boolean tryFinishPrograms() {
    if (progsReady) return true;
    if (PAR) {
      int[] st = new int[1];
      for (Prog p : allProgs) { GLES30.glGetProgramiv(p.p, COMPLETION_STATUS_KHR, st, 0); if (st[0] == 0) return false; }
    }
    try { for (Prog p : allProgs) finish(p); }
    catch (RuntimeException e) { Log.e(TAG, "shader build failed: " + e.getMessage()); failed = true; return false; }
    progsReady = true;
    return true;
  }
  private boolean uploadNoise() {
    byte[] d = noiseData;
    if (d == null) {
      if (noiseThread == null || !noiseThread.isAlive()) { noiseData = d = noiseVolume(64); }
      else return false;
    }
    int N = 64;
    int[] id = new int[1];
    GLES30.glGenTextures(1, id, 0); noiseTex = id[0];
    GLES30.glActiveTexture(GLES30.GL_TEXTURE0 + NOISE_UNIT);
    GLES30.glBindTexture(GLES30.GL_TEXTURE_3D, noiseTex);
    GLES30.glPixelStorei(GLES30.GL_UNPACK_ALIGNMENT, 1);
    ByteBuffer bb = ByteBuffer.allocateDirect(d.length).order(ByteOrder.nativeOrder());
    bb.put(d).position(0);
    GLES30.glTexImage3D(GLES30.GL_TEXTURE_3D, 0, GLES30.GL_RG8, N, N, N, 0, GLES30.GL_RG, GLES30.GL_UNSIGNED_BYTE, bb);
    GLES30.glTexParameteri(GLES30.GL_TEXTURE_3D, GLES30.GL_TEXTURE_MIN_FILTER, GLES30.GL_LINEAR);
    GLES30.glTexParameteri(GLES30.GL_TEXTURE_3D, GLES30.GL_TEXTURE_MAG_FILTER, GLES30.GL_LINEAR);
    GLES30.glTexParameteri(GLES30.GL_TEXTURE_3D, GLES30.GL_TEXTURE_WRAP_S, GLES30.GL_REPEAT);
    GLES30.glTexParameteri(GLES30.GL_TEXTURE_3D, GLES30.GL_TEXTURE_WRAP_T, GLES30.GL_REPEAT);
    GLES30.glTexParameteri(GLES30.GL_TEXTURE_3D, GLES30.GL_TEXTURE_WRAP_R, GLES30.GL_REPEAT);
    GLES30.glPixelStorei(GLES30.GL_UNPACK_ALIGNMENT, 4);
    GLES30.glActiveTexture(GLES30.GL_TEXTURE0);
    noiseData = null;
    noiseUploaded = true;
    return true;
  }
  // can we really render to RGBA16F here (extension advertised is not always enough)
  private boolean probeHalfFloat() {
    int[] t = new int[1], f = new int[1];
    GLES30.glGenTextures(1, t, 0);
    GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, t[0]);
    GLES30.glTexImage2D(GLES30.GL_TEXTURE_2D, 0, GLES30.GL_RGBA16F, 4, 4, 0, GLES30.GL_RGBA, GLES30.GL_HALF_FLOAT, null);
    GLES30.glGenFramebuffers(1, f, 0);
    GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, f[0]);
    GLES30.glFramebufferTexture2D(GLES30.GL_FRAMEBUFFER, GLES30.GL_COLOR_ATTACHMENT0, GLES30.GL_TEXTURE_2D, t[0], 0);
    boolean ok = GLES30.glCheckFramebufferStatus(GLES30.GL_FRAMEBUFFER) == GLES30.GL_FRAMEBUFFER_COMPLETE;
    GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, 0);
    GLES30.glDeleteFramebuffers(1, f, 0);
    GLES30.glDeleteTextures(1, t, 0);
    return ok;
  }

  private static FloatBuffer floats(float[] a) {
    FloatBuffer b = ByteBuffer.allocateDirect(a.length * 4).order(ByteOrder.nativeOrder()).asFloatBuffer();
    b.put(a).position(0);
    return b;
  }
  private int makeTex(int w, int h, int filter, boolean ldr) {
    int[] id = new int[1];
    GLES30.glGenTextures(1, id, 0);
    GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, id[0]);
    if (HDR && !ldr) GLES30.glTexImage2D(GLES30.GL_TEXTURE_2D, 0, GLES30.GL_RGBA16F, w, h, 0, GLES30.GL_RGBA, GLES30.GL_HALF_FLOAT, null);
    else GLES30.glTexImage2D(GLES30.GL_TEXTURE_2D, 0, GLES30.GL_RGBA8, w, h, 0, GLES30.GL_RGBA, GLES30.GL_UNSIGNED_BYTE, null);
    GLES30.glTexParameteri(GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_MIN_FILTER, filter);
    GLES30.glTexParameteri(GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_MAG_FILTER, filter);
    GLES30.glTexParameteri(GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_WRAP_S, GLES30.GL_CLAMP_TO_EDGE);
    GLES30.glTexParameteri(GLES30.GL_TEXTURE_2D, GLES30.GL_TEXTURE_WRAP_T, GLES30.GL_CLAMP_TO_EDGE);
    return id[0];
  }
  private RT makeRT(int w, int h) { return makeRT(w, h, GLES30.GL_LINEAR, false, false, false); }
  // aux: an extra 8-bit "film info" attachment (virtual depth + class); depth: a depth buffer (dots occlude each other)
  private RT makeRT(int w, int h, int filter, boolean aux, boolean depth, boolean ldr) {
    RT rt = new RT();
    rt.w = w; rt.h = h;
    rt.tex = makeTex(w, h, filter, ldr);
    int[] id = new int[1];
    GLES30.glGenFramebuffers(1, id, 0); rt.fb = id[0];
    GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, rt.fb);
    GLES30.glFramebufferTexture2D(GLES30.GL_FRAMEBUFFER, GLES30.GL_COLOR_ATTACHMENT0, GLES30.GL_TEXTURE_2D, rt.tex, 0);
    if (aux) {
      rt.aux = makeTex(w, h, GLES30.GL_NEAREST, true);
      GLES30.glFramebufferTexture2D(GLES30.GL_FRAMEBUFFER, GLES30.GL_COLOR_ATTACHMENT1, GLES30.GL_TEXTURE_2D, rt.aux, 0);
      GLES30.glDrawBuffers(2, new int[]{GLES30.GL_COLOR_ATTACHMENT0, GLES30.GL_COLOR_ATTACHMENT1}, 0);
    }
    if (depth) {
      GLES30.glGenRenderbuffers(1, id, 0); rt.rb = id[0];
      GLES30.glBindRenderbuffer(GLES30.GL_RENDERBUFFER, rt.rb);
      GLES30.glRenderbufferStorage(GLES30.GL_RENDERBUFFER, GLES30.GL_DEPTH_COMPONENT24, w, h);
      GLES30.glFramebufferRenderbuffer(GLES30.GL_FRAMEBUFFER, GLES30.GL_DEPTH_ATTACHMENT, GLES30.GL_RENDERBUFFER, rt.rb);
    }
    int st = GLES30.glCheckFramebufferStatus(GLES30.GL_FRAMEBUFFER);
    if (st != GLES30.GL_FRAMEBUFFER_COMPLETE) Log.w(TAG, "framebuffer " + w + "x" + h + " incomplete: 0x" + Integer.toHexString(st));
    // GLES leaves a new texture's contents undefined (WebGL zero-fills it, and the web page relies on that). A rebuild
    // (fold / unfold, the automatic resolution drop) gets recycled GPU memory, and old bytes read as half floats are
    // often NaN / Inf. The accumulators then keep them forever: even their "fresh" pass (mix factor 1) does
    // NaN * 0 + cur = NaN, and the bloom smears one bad pixel over the whole screen (an all-black wallpaper).
    GLES30.glDisable(GLES30.GL_SCISSOR_TEST);
    GLES30.glColorMask(true, true, true, true);
    GLES30.glClearColor(0, 0, 0, 0);
    int bits = GLES30.GL_COLOR_BUFFER_BIT;
    if (depth) { GLES30.glDepthMask(true); GLES30.glClearDepthf(1); bits |= GLES30.GL_DEPTH_BUFFER_BIT; }
    GLES30.glClear(bits);
    return rt;
  }
  private Pair pair(int w, int h) { return pair(w, h, GLES30.GL_LINEAR); }
  private Pair pair(int w, int h, int filter) {
    Pair p = new Pair();
    p.read = makeRT(w, h, filter, false, false, false);
    p.write = makeRT(w, h, filter, false, false, false);
    return p;
  }
  private static void freeRT(RT rt) {
    if (rt == null) return;
    int[] t = {rt.tex};
    GLES30.glDeleteTextures(1, t, 0);
    if (rt.aux != 0) { t[0] = rt.aux; GLES30.glDeleteTextures(1, t, 0); }
    if (rt.rb != 0) { t[0] = rt.rb; GLES30.glDeleteRenderbuffers(1, t, 0); }
    t[0] = rt.fb; GLES30.glDeleteFramebuffers(1, t, 0);
  }
  private static void freePair(Pair p) { if (p != null) { freeRT(p.read); freeRT(p.write); } }
  private void freeLight() {
    freeRT(RT.lightA); freeRT(RT.lightB); freeRT(RT.lightR); freePair(RT.lightH);
    freeRT(RT.homeA); freeRT(RT.homeB); freeRT(RT.homeR); freePair(RT.homeH);
  }
  private void freeAllRT() {
    if (RT == null) return;
    freeRT(RT.ref); freeRT(RT.volA); freeRT(RT.volB); freePair(RT.med); freeRT(RT.dots); freePair(RT.trail);
    freePair(RT.refS); freeLight();
    for (RT b : RT.bloom) freeRT(b);
    RT = null;
  }
  private void freeFluid() {
    if (FLD == null) return;
    freePair(FLD.vel); freePair(FLD.pres); freeRT(FLD.div); freeRT(FLD.curl);
    FLD = null;
  }

  // ---------------------------------------------------------------- uniforms on the current program
  private void use(Prog p) { GLES30.glUseProgram(p.p); cur = p; texUnit = 0; }
  private void target(RT rt) { GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, rt.fb); GLES30.glViewport(0, 0, rt.w, rt.h); }
  private void quad() { GLES30.glBindVertexArray(quadVao); GLES30.glDrawArrays(GLES30.GL_TRIANGLES, 0, 3); }
  private Integer loc(String n) { return cur.U.get(n); }
  private void f1(String n, double v) { Integer l = loc(n); if (l != null) GLES30.glUniform1f(l, (float) v); }
  private void f2(String n, double a, double b) { Integer l = loc(n); if (l != null) GLES30.glUniform2f(l, (float) a, (float) b); }
  private void f3(String n, double a, double b, double c) { Integer l = loc(n); if (l != null) GLES30.glUniform3f(l, (float) a, (float) b, (float) c); }
  private void f3(String n, double[] v) { f3(n, v[0], v[1], v[2]); }
  private void f4(String n, double a, double b, double c, double d) { Integer l = loc(n); if (l != null) GLES30.glUniform4f(l, (float) a, (float) b, (float) c, (float) d); }
  private void i1(String n, int v) { Integer l = loc(n); if (l != null) GLES30.glUniform1i(l, v); }
  private void fv(String n, float[] v) { Integer l = loc(n); if (l != null) GLES30.glUniform1fv(l, v.length, v, 0); }
  private void m3(String n, float[] m) { Integer l = loc(n); if (l != null) GLES30.glUniformMatrix3fv(l, 1, false, m, 0); }
  private void m4(String n, float[] m) { Integer l = loc(n); if (l != null) GLES30.glUniformMatrix4fv(l, 1, false, m, 0); }
  // web bindTextures(): units from 0 in order, sampler uniform = unit
  private void tex(String n, int t) {
    GLES30.glActiveTexture(GLES30.GL_TEXTURE0 + texUnit);
    GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, t);
    i1(n, texUnit);
    texUnit++;
  }
  private void setCommon() {
    f1("uTime", cTime); f3("uSunDir", cSunDir); f3("uSunCol", cSunCol); fv("uSeam", cSeam); f1("uSeamSum", cSeamSum); f3("uSeamCol", SEAM_COL); f1("uFogDen", cFogDen);
    f1("uBeamLen", T("beamLen")); f1("uBeamSpread", T("beamSpread")); f1("uHaloAmt", T("halo")); f1("uCoreAmt", T("core")); f1("uBeamAmt", T("beam"));
    f1("uMistFlow", reduced ? 0 : T("mistFlow")); f1("uMistContrast", T("mistContrast")); f1("uMistScale", T("mistScale")); i1("uNoise3", NOISE_UNIT); f1("uMistLo", lite ? 1 : 0);
    f3("uHome", CAM.pos); f1("uCorK", cCorK); f1("uCorMax", cCorMax); f1("uCorSide", T("corSide"));
  }

  // ---------------------------------------------------------------- particles (ensureParticles)
  private void ensureParticles(int n, Wat wat) {
    int[] ends = new int[6];
    int end = 0, extra = 0;
    for (int k = 0; k < 4; k++) {
      end += (int) Math.round(n * KIND_SHARE[k]);
      if (k == 3) { extra = (int) Math.round(n * KIND_SHARE[3] * BEAM_DUST); end += extra; }
      ends[k] = end;
    }
    int nw = n - (end - extra);
    ends[4] = end + (int) Math.round(nw * wat.kFar);
    ends[5] = ends[4] + (int) Math.round(nw * wat.kFoot);
    int total = ends[5];
    if (n == ptKeyN && ends[4] == ptKeyFar && total == ptKeyTotal) return;
    float[] a = new float[total * 9];
    Rng r = new Rng(0x9e3779b9);
    int kind = 0;
    for (int i = 0; i < total; i++) {
      while (kind < 5 && i >= ends[kind]) kind++;
      int o = i * 9;
      for (int k = 0; k < 8; k++) a[o + k] = (float) r.next();
      a[o + 8] = kind;
    }
    GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, ptBuf);
    GLES30.glBufferData(GLES30.GL_ARRAY_BUFFER, total * 36, floats(a), GLES30.GL_STATIC_DRAW);
    GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, 0);
    ptN = total; ptN0 = ends[0]; ptNFar = ends[4];
    ptKeyN = n; ptKeyFar = ends[4]; ptKeyTotal = total;
  }

  // ---------------------------------------------------------------- 64^3 tileable noise (R soft fbm, G ridged fbm)
  private static byte[] noiseVolume(int N) {
    Rng rnd = new Rng(0x2f6b9a3d);
    int[] P = {4, 8, 16};
    double[] Wt = {0.5, 0.3, 0.2};
    float[][] LA = new float[3][], LB = new float[3][];
    for (int q = 0; q < 3; q++) LA[q] = lattice(rnd, P[q]);
    for (int q = 0; q < 3; q++) LB[q] = lattice(rnd, P[q]);
    byte[] out = new byte[N * N * N * 2];
    int o = 0;
    for (int z = 0; z < N; z++) for (int y = 0; y < N; y++) for (int x = 0; x < N; x++) {
      double r = 0, g = 0;
      for (int q = 0; q < 3; q++) {
        int Pq = P[q];
        double k = (double) Pq / N;
        r += Wt[q] * vn(LA[q], Pq, x * k, y * k, z * k);
        double n = vn(LB[q], Pq, x * k + 0.37, y * k, z * k);
        g += Wt[q] * (1 - Math.abs(2 * n - 1));
      }
      out[o++] = (byte) Math.max(0, Math.min(255, Math.round((0.5 + (r - 0.5) * 1.9) * 255)));
      out[o++] = (byte) Math.max(0, Math.min(255, Math.round((0.5 + (g - 0.70) * 2.1) * 255)));
    }
    return out;
  }
  private static float[] lattice(Rng rnd, int P) { float[] a = new float[P * P * P]; for (int i = 0; i < a.length; i++) a[i] = (float) rnd.next(); return a; }
  private static double fade(double t) { return t * t * (3 - 2 * t); }
  private static double vn(float[] Lt, int P, double x, double y, double z) {
    int xi = (int) Math.floor(x), yi = (int) Math.floor(y), zi = (int) Math.floor(z);
    double fx = fade(x - xi), fy = fade(y - yi), fz = fade(z - zi);
    int i0 = ((xi % P) + P) % P, j0 = ((yi % P) + P) % P, k0 = ((zi % P) + P) % P;
    int i1 = (i0 + 1) % P, j1 = (j0 + 1) % P, k1 = (k0 + 1) % P;
    double g000 = Lt[(k0 * P + j0) * P + i0], g100 = Lt[(k0 * P + j0) * P + i1], g010 = Lt[(k0 * P + j1) * P + i0], g110 = Lt[(k0 * P + j1) * P + i1];
    double g001 = Lt[(k1 * P + j0) * P + i0], g101 = Lt[(k1 * P + j0) * P + i1], g011 = Lt[(k1 * P + j1) * P + i0], g111 = Lt[(k1 * P + j1) * P + i1];
    double a = g000 + (g100 - g000) * fx, b = g010 + (g110 - g010) * fx;
    double c = g001 + (g101 - g001) * fx, d = g011 + (g111 - g011) * fx;
    double e = a + (b - a) * fy, f = c + (d - c) * fy;
    return e + (f - e) * fz;
  }

  // ================================================================ size and framing
  private double lightRes() { return lite ? 0.22 : quality == 2 ? 0.5 : 0.42; }

  private void doResize() {
    cssW = Math.max(1, physW / dprIn); cssH = Math.max(1, physH / dprIn);
    double dpr = Math.min(dprIn, 2);
    double w0 = cssW * dpr, h0 = cssH * dpr;
    double k = Math.min(1, Math.sqrt(BUDGET[lite ? 0 : quality] / (w0 * h0))) * dynK;
    renderScale = k * dpr;
    int w = (int) Math.max(2, Math.round(w0 * k)), h = (int) Math.max(2, Math.round(h0 * k));
    sizeCss = Math.sqrt(clamp(Math.min(cssW * 1.6, cssH) / 900, 0.35, 4));
    int n = (int) Math.round(NTIER[quality] * kDensity * clamp(cssW * cssH / (1440.0 * 900) / (sizeCss * sizeCss), 0.2, 2.2));
    ensureParticles(n, waterFor(camFor((double) w / h)));
    double aspect = (double) w / h, refPx = clamp(n * 1.25, 120e3, 620e3);
    int rw = (int) Math.max(16, Math.round(Math.sqrt(refPx * aspect) / 16) * 16), rh = (int) Math.max(16, Math.round(rw / aspect));
    int hw = Math.max(1, rw >> 1), hh = Math.max(1, rh >> 1);
    int lw = (int) Math.max(8, Math.round(w * lightRes())), lh = (int) Math.max(8, Math.round(h * lightRes()));
    if (RT != null && w == W && h == H) {
      if (RT.lightA.w != lw || RT.lightA.h != lh) {
        freeLight();
        RT.lightA = makeRT(lw, lh); RT.lightB = makeRT(lw, lh); RT.lightR = makeRT(lw, lh); RT.lightH = pair(lw, lh); RT.lightFresh = true;
        RT.homeA = makeRT(lw, lh); RT.homeB = makeRT(lw, lh); RT.homeR = makeRT(lw, lh); RT.homeH = pair(lw, lh); RT.homeFresh = true;
        lightAge = 1000000000; need = true;
      }
      if (RT.ref.w != rw || RT.ref.h != rh) {
        freeRT(RT.ref); freeRT(RT.volA); freeRT(RT.volB);
        freePair(RT.refS); RT.refS = pair(rw, rh); RT.refFresh = true;
        RT.ref = makeRT(rw, rh, GLES30.GL_LINEAR, true, false, false); RT.volA = makeRT(hw, hh); RT.volB = makeRT(hw, hh); filmAge = 1000000000; need = true;
      }
      return;
    }
    W = w; H = h;
    freeAllRT();
    freeRT(finalRT);
    finalRT = makeRT(W, H, GLES30.GL_LINEAR, false, false, true);   // stands in for the canvas (RGBA8, sRGB-encoded values)
    double ms = clamp(Math.round(Math.min(W, H) / 5.0), 96, 300) / Math.min(W, H);
    RTs R = new RTs();
    R.ref = makeRT(rw, rh, GLES30.GL_LINEAR, true, false, false); R.refS = pair(rw, rh); R.volA = makeRT(hw, hh); R.volB = makeRT(hw, hh);
    R.med = pair((int) Math.max(8, Math.round(W * ms)), (int) Math.max(8, Math.round(H * ms)));
    R.dots = makeRT(W, H, GLES30.GL_LINEAR, false, true, false); R.trail = pair(W, H);
    R.lightA = makeRT(lw, lh); R.lightB = makeRT(lw, lh); R.lightR = makeRT(lw, lh); R.lightH = pair(lw, lh);
    R.homeA = makeRT(lw, lh); R.homeB = makeRT(lw, lh); R.homeR = makeRT(lw, lh); R.homeH = pair(lw, lh);
    int bw = Math.max(1, W >> 1), bh = Math.max(1, H >> 1);
    for (int i = 0; i < 6; i++) { R.bloom[i] = makeRT(bw, bh); bw = Math.max(1, bw >> 1); bh = Math.max(1, bh >> 1); }
    RT = R;
    filmAge = lightAge = medAge = 1000000000;
    makeFluid();
    vptSun = vptPulse = vptPulse2 = null;
    for (Stir q : stirPts.values()) q.prev = null;
    frameCamera();
    need = true; skipPerf = 30;
    GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, 0);
  }
  private void frameCamera() { CAM = camFor((double) W / H); WAT = waterFor(CAM); }

  // live camera: move from the film camera along its right / up / forward by ox / oy / oz (times D), still aiming at C.aim
  private static Live liveCam(Cam C, double ox, double oy, double oz) {
    double[] f0 = norm(sub(C.aim, C.pos)), r0 = norm(cross(f0, UP)), u0 = cross(r0, f0);
    double[] pos = add(C.pos, mul(r0, ox * C.D));
    pos = add(pos, mul(u0, oy * C.D));
    pos = add(pos, mul(f0, oz * C.D));
    pos[1] = Math.max(pos[1], 0.25);
    Live l = new Live();
    l.pos = pos; l.f = norm(sub(C.aim, pos)); l.r = norm(cross(l.f, UP)); l.u = cross(l.r, l.f);
    return l;
  }
  private Wat waterFor(Cam C) {
    double[] f0 = norm(sub(C.aim, C.pos)), fh = norm(v3(f0[0], 0, f0[2]));
    double far = 900, old = C.pos[1] / (C.tanY * OS * 1.05);
    double split = Math.min(old, nearest(C, fh, 0) * 0.85);
    double hi = Math.min(split, nearest(C, fh, 1) * 0.9), lo = clamp(nearest(C, fh, AMP_MAX) * 0.9, 0.1, hi * 0.75);
    double pad = C.tanX * 0.02 * C.D, a = C.tanX * OS;
    double L0 = Math.log(far / old), mA = Math.log(hi / lo) / 2, mBfar = pad / a * (1 / split - 1 / far), mBfoot = pad / a * (1 / hi - 1 / split);
    Wat w = new Wat();
    w.lo = lo; w.hi = hi; w.split = split; w.far = far; w.pad = pad; w.mA = mA; w.mBfar = mBfar; w.mBfoot = mBfoot; w.fh = fh;
    w.kFar = (Math.log(far / split) + mBfar) / L0;
    w.kFoot = (mA + Math.log(split / hi) + mBfoot) / L0;
    return w;
  }
  private double nearest(Cam C, double[] fh, double a) {
    double m = Double.POSITIVE_INFINITY;
    double[] pxs = {-a, 0, a};
    for (double px : pxs) for (int sx = -1; sx <= 1; sx += 2) {
      Live Lc = liveCam(C, (px * camPx + sx * CAM_SX) * C.lat, -a * camPy - CAM_SY, -CAM_DOLLY);
      m = Math.min(m, bottomReach(Lc, C, fh, -1, 1));
    }
    return m;
  }
  private static double bottomReach(Live Lc, Cam C, double[] fh, double ny, double nx) {
    double m = Double.POSITIVE_INFINITY;
    for (int e = -1; e <= 1; e += 2) {
      double[] ray = add(add(Lc.f, mul(Lc.u, ny * C.tanY)), mul(Lc.r, e * nx * C.tanX));
      if (ray[1] < -1e-6) m = Math.min(m, dot(sub(add(Lc.pos, mul(ray, -Lc.pos[1] / ray[1])), C.pos), fh));
    }
    return m;
  }
  private static Cam camFor(double aspect) {
    Cam c = new Cam();
    c.fovY = lerp(30, 50, sstep(1.25, 0.5, aspect)) * Math.PI / 180;
    c.tanY = Math.tan(c.fovY / 2); c.tanX = c.tanY * aspect;
    double R = 9.3 + 1.15;
    double D = R / (lerp(0.56, 0.50, sstep(0.6, 1.2, aspect)) * c.tanY);
    D = Math.max(D, R / (lerp(0.94, 0.84, sstep(0.6, 1.2, aspect)) * c.tanX));
    c.D = D;
    double camH = 0.031 * D;
    double yaw = lerp(0.05, 0.085, sstep(0.6, 1.3, aspect));
    double[] pos = {-Math.tan(yaw) * D, camH, D};
    double horiz = Math.hypot(pos[0], pos[2]);
    double yc = lerp(0.50, 0.535, sstep(0.6, 1.3, aspect));
    double angAim = Math.atan2(-camH, horiz) - Math.atan((1 - 2 * yc) * c.tanY);
    double[] fwd = norm(v3(-pos[0], 0, -pos[2]));
    c.aim = v3(pos[0] + fwd[0] * horiz, camH + Math.tan(angAim) * horiz, pos[2] + fwd[2] * horiz);
    c.pos = pos;
    double[] Ld = norm(sub(v3(0, 0.58 * (9.3 - 1.15), 0), pos));
    c.lat = clamp(c.tanX / 0.43, 0.45, 1);
    c.elDay = Math.asin(Ld[1]); c.az = Math.atan2(Ld[0], -Ld[2]);
    return c;
  }

  // ================================================================ fluid
  private void makeFluid() {
    if (!HDR) return;
    freeFluid();
    double a = cssW / cssH;
    int w, h;
    if (a >= 1) { h = (int) clamp(Math.round(FL_SIM / a), 64, FL_SIM); w = (int) Math.round(h * a); }
    else { w = (int) clamp(Math.round(FL_SIM * a), 64, FL_SIM); h = (int) Math.round(w / a); }
    Fluid F = new Fluid();
    F.w = w; F.h = h;
    F.vel = pair(w, h); F.pres = pair(w, h, GLES30.GL_NEAREST);
    F.div = makeRT(w, h, GLES30.GL_NEAREST, false, false, false); F.curl = makeRT(w, h, GLES30.GL_NEAREST, false, false, false);
    FLD = F;
  }
  private static double dissip(double v, double e) { return Math.pow(clamp(v, 0, 1), Math.max(0, e) * 60); }
  // inject velocity along "previous position -> current position"; CSS px of the view, y down
  private void fluidSplat(double x, double y, double dx, double dy, double radius, double px, double py) {
    if (FLD == null) return;
    // a non-finite splat spreads over the whole field through the pressure solve
    if (!(Double.isFinite(x) && Double.isFinite(y) && Double.isFinite(dx) && Double.isFinite(dy)
        && Double.isFinite(radius) && Double.isFinite(px) && Double.isFinite(py))) return;
    double r = radius / 200;
    GLES30.glDisable(GLES30.GL_BLEND);
    use(fSplat); target(FLD.vel.write);
    tex("uTarget", FLD.vel.read.tex);
    f1("aspectRatio", cssW / cssH); f2("point", x / cssW, 1 - y / cssH); f2("prevPoint", px / cssW, 1 - py / cssH);
    f3("color", dx, -dy, 0); f1("radius", r * r);
    quad();
    FLD.vel.swap();
    FLD.until = nowMs() + 5000;
  }
  private boolean fluidLive() { return FLD != null && nowMs() < FLD.until; }
  private void flpass(Prog p, RT rt) { use(p); target(rt); f2("texelSize", 1.0 / FLD.w, 1.0 / FLD.h); }
  private void stepFluid(double dt) {
    if (!fluidLive()) return;
    double e = Math.min(dt, 1 / 30.0);
    Pair V = FLD.vel, Pr = FLD.pres;
    GLES30.glDisable(GLES30.GL_BLEND);
    flpass(fCurl, FLD.curl); tex("uVelocity", V.read.tex); quad();
    flpass(fVort, V.write); tex("uVelocity", V.read.tex); tex("uCurl", FLD.curl.tex); f1("curl", FL_CURL); f1("dt", e); quad(); V.swap();
    flpass(fDiv, FLD.div); tex("uVelocity", V.read.tex); quad();
    flpass(fClear, Pr.write); tex("uTexture", Pr.read.tex); f1("value", dissip(FL_PRES_DISS, e)); quad(); Pr.swap();
    for (int i = 0; i < FL_ITERS; i++) { flpass(fPres, Pr.write); tex("uPressure", Pr.read.tex); tex("uDivergence", FLD.div.tex); quad(); Pr.swap(); }
    flpass(fGrad, V.write); tex("uPressure", Pr.read.tex); tex("uVelocity", V.read.tex); quad(); V.swap();
    flpass(fAdvect, V.write); tex("uVelocity", V.read.tex); tex("uSource", V.read.tex); f1("dt", e); f1("dissipation", dissip(FL_VEL_DISS, e)); quad(); V.swap();
  }
  private double[] project(double[] vp, double[] p, double k) {
    double x = vp[0] * p[0] + vp[4] * p[1] + vp[8] * p[2] + vp[12];
    double y = vp[1] * p[0] + vp[5] * p[1] + vp[9] * p[2] + vp[13];
    double w = vp[3] * p[0] + vp[7] * p[1] + vp[11] * p[2] + vp[15];
    if (w <= 1e-4) return null;
    return new double[]{(x / w * k * 0.5 + 0.5) * cssW, (0.5 - y / w * k * 0.5) * cssH};
  }
  // returns the new "previous position" for that key
  private double[] dragFluid(double[] prev, double[] p, double strength, double radius) {
    if (p == null || prev == null) return p;
    double dx = p[0] - prev[0], dy = p[1] - prev[1], d = Math.hypot(dx, dy);
    if (d < 0.02 || d > cssH * 0.25) return p;
    fluidSplat(p[0], p[1], dx * FL_FORCE * strength, dy * FL_FORCE * strength, FL_RADIUS * radius, prev[0], prev[1]);
    return p;
  }

  // ================================================================ frame pacing
  private void sampleVsync(double ms) {
    if (!(ms > 2 && ms < 60)) return;
    if (vsyncN < vsyncWin.length) vsyncWin[vsyncN++] = ms;
    else { System.arraycopy(vsyncWin, 1, vsyncWin, 0, vsyncWin.length - 1); vsyncWin[vsyncWin.length - 1] = ms; }
    double[] s = java.util.Arrays.copyOf(vsyncWin, vsyncN);
    java.util.Arrays.sort(s);
    vsync = s[s.length >> 1];
  }
  /** Host: the frames around now are slow for reasons outside the wallpaper (the shell is redrawing glass every frame):
   *  don't count them towards the "can't keep up" resolution drop, which only ever goes down. Render thread. */
  void perfHold() { if (skipPerf < 12) skipPerf = 12; }
  void setBudget(int level, boolean morph) {
    thermal = level;
    morphing = morph;
    // 切页的快照和合成开销是暂时的，不能触发只降不升的分辨率回退。
    if (morph) perfHold();
  }
  // frame-rate cap at this moment (touch tier: 60 while something moves fast, otherwise 30)
  private double rates(double now, double vx, double vy, double pAmp) {
    boolean busy = tSun.moving() || L.moving() || slow || intro < 1 || (now - ptrLast < 1200) || Math.hypot(vx, vy) > 0.002 || (now - stirLast < 1500);
    boolean active = busy || (!lite && (pAmp > 0.01 || fluidLive()));
    rBusy = busy;
    return lite ? WallBudget.fps(thermal, morphing, active) : ((eco && !active && !need) ? 30 : 120);
  }
  // from the lastNow vsync onwards, find the first vsync that must draw or may change the cap; worth sleeping -> ms
  private double napDelay() {
    if (vsyncN < 5) return 0;
    double v = vsync, dt = Math.min(0.1, v / 1000), w = 4.2;
    double tx = parallaxOn ? ptrTx * amp : 0, ty = parallaxOn ? ptrTy * amp : 0;
    boolean night = L.v > 0.985 && !L.moving() && !reduced;
    double x = ptrX, y = ptrY, vx = ptrVx, vy = ptrVy, nc = nightClock;
    Pulse pl = new Pulse(); pl.theta = pulse.theta; pl.amp = pulse.amp;
    int j = 1;
    for (; j <= 48; j++) {
      double t = lastNow + j * v, cap = rates(t, vx, vy, pl.amp);
      if (rBusy || t - lastRender >= 1000 / cap - 3) break;
      vx += (w * w * (tx - x) - 2 * w * vx) * dt; vy += (w * w * (ty - y) - 2 * w * vy) * dt;
      x += vx * dt; y += vy * dt;
      if (night) { nc += dt; pulseAt(nc, pl); } else pl.amp *= Math.exp(-dt * 6);
    }
    double at = lastNow + (j - 1.5) * v;
    if (at <= lastNow + v) return 0;
    napSpan = j * v;
    return Math.max(1, at - nowMs());
  }
  private void seamLevels(double t) {
    double Lv = L.v, spread = 2.2, sum = 0;
    for (int k = 1; k <= 16; k++) {
      double u = (16 - k) / 15.0;
      double x = clamp(Lv * (1 + spread) - u * spread, 0, 1);
      double lv = 1 - Math.pow(1 - x, 3);
      if (dirUp && !reduced && x > 0 && x < 1) lv += 0.9 * flash * Math.exp(-Math.pow((x - 0.3) / 0.15, 2));
      lv *= 0.93 + 0.07 * Math.sin(t * 0.8 + k * 1.9);
      lv *= 1 + pulse.amp * 1.5 * Math.exp(-Math.pow((k * Math.PI / 17 - pulse.theta) / 0.12, 2));
      cSeam[k - 1] = (float) lv; sum += lv;
    }
    cSeamSum = sum;
  }
  private static void pulseAt(double nc, Pulse o) {
    double per = 9, travel = 2.8, ph = (nc - 2.2) % per;
    if (nc > 2.2 && ph < travel) {
      double u = ph / travel, e = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
      o.theta = Math.PI + 0.35 - (Math.PI + 0.7) * e;
      o.amp = Math.pow(Math.sin(Math.PI * u), 0.6);
    } else o.amp = 0;
  }
  private void update(double dt, double dtReal) {
    tSun.update(dt); L.update(dt);
    flash += (((mode != MODE_SKY || L.moving()) ? 1 : 0) - flash) * (1 - Math.exp(-dtReal * 2.5));
    boolean dk = tSun.v > 0.5;
    darkNow = dk;
    if (dk != wasDark) { wasDark = dk; ThemeCross tc = themeCross; if (tc != null) try { tc.onCross(dk); } catch (Throwable ignored) {} }
    if (L.v > 0.985 && !L.moving() && !reduced) { nightClock += dt; pulseAt(nightClock, pulse); }
    else { nightClock = 0; pulse.amp *= Math.exp(-dt * 6); }
    double w = 4.2, tx = parallaxOn ? ptrTx * amp : 0, ty = parallaxOn ? ptrTy * amp : 0;
    ptrVx += (w * w * (tx - ptrX) - 2 * w * ptrVx) * dtReal; ptrVy += (w * w * (ty - ptrY) - 2 * w * ptrVy) * dtReal;
    ptrX += ptrVx * dtReal; ptrY += ptrVy * dtReal;
    if (intro < 1) intro = Math.min(1, intro + dt / 2.4);
  }
  private void step(double ms) {
    double dtReal = Math.min(0.1, ms / 1000), speed = slow ? 0.25 : 1;
    if (!still) simTime += dtReal * speed;
    update(dtReal * speed, dtReal);
  }

  private long frameImpl(double now) {
    rendered = false;
    if (failed) return -1;
    drainInputs();
    if (!progsReady && !tryFinishPrograms()) return failed ? -1 : 0;   // web: poll every RAF until compiled
    if (!noiseUploaded && !uploadNoise()) return 0;
    if (!running) {
      if (physW < 2 || physH < 2) return -1;   // no size yet: resize() wakes us
      running = true; bootT = lastNow = now; sizeDirty = true;
    }
    if (sizeDirty) { sizeDirty = false; doResize(); forceDraw = true; }
    if (RT == null) return -1;
    try { tick(now); }
    catch (RuntimeException e) { if (errLogs++ < 5) Log.e(TAG, "frame", e); }   // web: try / finally, the loop keeps going
    finally { restoreState(); }
    // plan(): either the next vsync or a nap
    double d = napDelay();
    if (d > 0) { napped = true; return (long) Math.max(1, Math.floor(d)); }
    chain = true;
    return 0;
  }
  private void tick(double now) {
    double span = now - lastNow;
    int k = 1;
    if (napped) { if (span <= napSpan + 1.5 * vsync) k = (int) Math.max(0, Math.round(span / vsync)); }
    else if (chain) sampleVsync(span);
    napped = false; chain = false;
    for (int i = 1; i < k; i++) step(span / k);
    lastNow = now;
    double cap = rates(now, ptrVx, ptrVy, pulse.amp);
    if (k > 0) step(span / k);
    if (!forceDraw && now - lastRender < 1000 / cap - 3) return;
    // can't keep up: drop the render resolution one notch (only ever down)
    if (cap >= 30 && hasRendered && !fixedRes && skipPerf-- <= 0) {
      perfN++; if (now - lastRender > (cap > 30 ? 24 : 46)) slowN++;
      if (perfN >= 40) { if (slowN >= 26 && dynK > 0.5) { dynK = Math.max(0.5, dynK * 0.82); doResize(); } perfN = slowN = 0; }
    }
    double frameDt = hasRendered ? Math.min(0.1, (now - lastRender) / 1000) : 1 / 60.0;
    lastRender = now; hasRendered = true; need = false; forceDraw = false;
    draw(simTime, frameDt, now);
    rendered = true;
    if (!ready) ready = true;
    selfCheck(now);
  }

  // ---------------------------------------------------------------- backstop: all-black final image
  // Every few seconds the final image is reduced to one pixel (the brightest channel over a 16x16 grid, times 16) and
  // read back through a pixel-pack buffer + fence, so the frame never waits on the GPU. No healthy frame is that dark
  // everywhere: even the night sky sits around 10/255 and the arch glows; a broken pipeline is black (NaN stores as 0,
  // and where mdFin catches it, only the final pass's +-1/255 dither is left). Two black probes in a row = rebuild
  // every buffer, the same way a resize does.
  private static final String FS_CHECK = "#version 300 es\nprecision highp float;\nprecision highp sampler2D;\n"
      + "uniform sampler2D uTex; out vec4 fragColor;\n"
      + "void main(){ float m = 0.0;\n"
      + "  for (int y = 0; y < 16; y++) for (int x = 0; x < 16; x++) {\n"
      + "    vec3 c = textureLod(uTex, (vec2(float(x), float(y)) + 0.5)/16.0, 0.0).rgb; m = max(m, max(c.r, max(c.g, c.b))); }\n"
      + "  fragColor = vec4(min(m*16.0, 1.0), 0.0, 0.0, 1.0); }\n";
  private static final double CHECK_EVERY_MS = 2500;
  private static final int BLACK_BELOW = 40;   // probe byte: brightest sample < 2.5/255
  private static final int MAX_HEALS = 8;

  private void selfCheck(double now) {
    if (chkOff || finalRT == null) return;
    if (chkFence != 0) {
      int st = GLES30.glClientWaitSync(chkFence, 0, 0);
      if (st == GLES30.GL_TIMEOUT_EXPIRED) return;   // not there yet: look again next frame
      GLES30.glDeleteSync(chkFence); chkFence = 0;
      if (st == GLES30.GL_WAIT_FAILED) return;
      GLES30.glBindBuffer(GLES30.GL_PIXEL_PACK_BUFFER, chkPbo);
      java.nio.Buffer b = GLES30.glMapBufferRange(GLES30.GL_PIXEL_PACK_BUFFER, 0, 4, GLES30.GL_MAP_READ_BIT);
      int v = b instanceof ByteBuffer ? ((ByteBuffer) b).get(0) & 0xff : -1;
      if (b != null) GLES30.glUnmapBuffer(GLES30.GL_PIXEL_PACK_BUFFER);
      GLES30.glBindBuffer(GLES30.GL_PIXEL_PACK_BUFFER, 0);
      if (v < 0) return;
      if (v < BLACK_BELOW) { if (++chkZero >= 2) heal(); }
      else chkZero = 0;
      return;
    }
    if (now < chkNext) return;
    chkNext = now + CHECK_EVERY_MS;
    if (chkProg == 0 && !checkInit()) return;
    target(chkRT);
    GLES30.glDisable(GLES30.GL_BLEND);
    GLES30.glUseProgram(chkProg);
    GLES30.glActiveTexture(GLES30.GL_TEXTURE0);
    GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, finalRT.tex);
    GLES30.glUniform1i(chkLoc, 0);
    quad();
    GLES30.glBindBuffer(GLES30.GL_PIXEL_PACK_BUFFER, chkPbo);
    GLES30.glReadPixels(0, 0, 1, 1, GLES30.GL_RGBA, GLES30.GL_UNSIGNED_BYTE, 0);
    GLES30.glBindBuffer(GLES30.GL_PIXEL_PACK_BUFFER, 0);
    chkFence = GLES30.glFenceSync(GLES30.GL_SYNC_GPU_COMMANDS_COMPLETE, 0);
  }
  private boolean checkInit() {
    int vs = GLES30.glCreateShader(GLES30.GL_VERTEX_SHADER), fs = GLES30.glCreateShader(GLES30.GL_FRAGMENT_SHADER);
    GLES30.glShaderSource(vs, VS_QUAD); GLES30.glCompileShader(vs);
    GLES30.glShaderSource(fs, FS_CHECK); GLES30.glCompileShader(fs);
    int p = GLES30.glCreateProgram();
    GLES30.glAttachShader(p, vs); GLES30.glAttachShader(p, fs);
    GLES30.glBindAttribLocation(p, 0, "aPos");
    GLES30.glLinkProgram(p);
    GLES30.glDeleteShader(vs); GLES30.glDeleteShader(fs);
    int[] ok = new int[1];
    GLES30.glGetProgramiv(p, GLES30.GL_LINK_STATUS, ok, 0);
    if (ok[0] == 0) {
      Log.w(TAG, "self-check shader: " + GLES30.glGetProgramInfoLog(p));
      GLES30.glDeleteProgram(p); chkOff = true; return false;
    }
    chkProg = p; chkLoc = GLES30.glGetUniformLocation(p, "uTex");
    chkRT = makeRT(1, 1, GLES30.GL_NEAREST, false, false, true);
    int[] id = new int[1];
    GLES30.glGenBuffers(1, id, 0); chkPbo = id[0];
    GLES30.glBindBuffer(GLES30.GL_PIXEL_PACK_BUFFER, chkPbo);
    GLES30.glBufferData(GLES30.GL_PIXEL_PACK_BUFFER, 4, null, GLES30.GL_STREAM_READ);
    GLES30.glBindBuffer(GLES30.GL_PIXEL_PACK_BUFFER, 0);
    return true;
  }
  private void heal() {
    chkZero = 0;
    heals++;
    Log.w(TAG, "final image was black twice in a row: rebuilding every buffer (#" + heals + ")");
    if (heals >= MAX_HEALS) { chkOff = true; Log.w(TAG, "self-check: giving up after " + heals + " rebuilds"); }
    W = H = 0;   // doResize only takes its full path (all targets + fluid) when the size changed
    sizeDirty = true; need = true;
  }
  private void checkRelease() {
    if (chkFence != 0) { GLES30.glDeleteSync(chkFence); chkFence = 0; }
    if (chkProg != 0) { GLES30.glDeleteProgram(chkProg); chkProg = 0; }
    if (chkPbo != 0) { GLES30.glDeleteBuffers(1, new int[]{chkPbo}, 0); chkPbo = 0; }
    freeRT(chkRT); chkRT = null;
  }
  private void restoreState() {
    GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, 0);
    GLES30.glBindVertexArray(0);
    GLES30.glUseProgram(0);
    GLES30.glDisable(GLES30.GL_BLEND);
    GLES30.glDisable(GLES30.GL_DEPTH_TEST);
    GLES30.glDepthMask(true);
    GLES30.glColorMask(true, true, true, true);
    GLES30.glActiveTexture(GLES30.GL_TEXTURE0);
  }

  // ================================================================ draw (web draw(time, dt, now))
  private void draw(double time, double dt, double now) {
    GLES30.glDisable(GLES30.GL_SCISSOR_TEST); GLES30.glDisable(GLES30.GL_STENCIL_TEST); GLES30.glDisable(GLES30.GL_CULL_FACE);
    GLES30.glActiveTexture(GLES30.GL_TEXTURE0 + NOISE_UNIT);
    GLES30.glBindTexture(GLES30.GL_TEXTURE_3D, noiseTex);
    GLES30.glActiveTexture(GLES30.GL_TEXTURE0);

    double tS = tSun.v;
    palette(tS);
    final double[][] pc = pal.col;
    final double[] pn = pal.num;
    // the sun: inside the arch by day, sinks to the centre at dusk, deep under the horizon at night
    double el = CAM.elDay - (CAM.elDay + 0.035) * sstep(0, 0.56, tS) - 0.21 * sstep(0.46, 1, tS);
    double[] sunDir = v3(Math.cos(el) * Math.sin(CAM.az), Math.sin(el), -Math.cos(el) * Math.cos(CAM.az));
    double sunUp = sstep(-0.045, 0.01, el);
    double[] sunCol = mul(pc[SUN], pn[SUNI] * sunUp);
    double D = CAM.D;
    // film camera: fixed
    double[] f0 = norm(sub(CAM.aim, CAM.pos)), r0 = norm(cross(f0, UP)), u0 = cross(r0, f0);
    float[] refRot = {(float) r0[0], (float) r0[1], (float) r0[2], (float) u0[0], (float) u0[1], (float) u0[2], (float) -f0[0], (float) -f0[1], (float) -f0[2]};
    double refTanX = CAM.tanX * OS, refTanY = CAM.tanY * OS;
    double[] refView = {r0[0], u0[0], -f0[0], 0, r0[1], u0[1], -f0[1], 0, r0[2], u0[2], -f0[2], 0, -dot(r0, CAM.pos), -dot(u0, CAM.pos), dot(f0, CAM.pos), 1};
    double[] refVP = mat4mul(perspective(2 * Math.atan(CAM.tanY * OS), (double) W / H, 0.3, 4000), refView);
    // live camera: parallax + its own slow sway / bob / dolly
    double br = reduced ? 0 : 1;
    double swayX = (Math.sin(time * 0.09) * 0.6 + Math.sin(time * 0.041 + 1.7) * 0.4) * CAM_SX * br;
    double swayY = Math.sin(time * 0.067 + 0.6) * CAM_SY * br;
    double dolly = Math.sin(time * 0.053 + 2.1) * CAM_DOLLY * br;
    Live lc = liveCam(CAM, (ptrX * camPx + swayX) * CAM.lat, -ptrY * camPy + swayY, dolly);
    double[] pos = lc.pos, f = lc.f, r = lc.r, u = lc.u;
    float[] camRot = {(float) r[0], (float) r[1], (float) r[2], (float) u[0], (float) u[1], (float) u[2], (float) -f[0], (float) -f[1], (float) -f[2]};
    double[] view = {r[0], u[0], -f[0], 0, r[1], u[1], -f[1], 0, r[2], u[2], -f[2], 0, -dot(r, pos), -dot(u, pos), dot(f, pos), 1};
    double[] proj = perspective(CAM.fovY, (double) W / H, 0.3, 4000);
    // no boot intro on native: zoom = (0, 0, 1)
    final boolean cam = false;
    double zx = 1, zy = -1;
    footOn = bottomReach(lc, CAM, WAT.fh, zy, zx) < WAT.split * 1.12;
    int nDots = footOn ? ptN : ptNFar;
    seamLevels(time);
    cTime = time; cSunDir = sunDir; cSunCol = sunCol; cFogDen = pn[FOGDEN];
    cCorK = Math.max(T("corK"), 0) * (CAM.D / 78) * lerp(1.8, 1, clamp((CAM.lat - 0.45) / 0.55, 0, 1)) * L.v;
    cCorMax = clamp(T("corMax"), 0.1, 0.7) * CAM.D;
    frameNo++;
    GLES30.glDisable(GLES30.GL_BLEND); GLES30.glDisable(GLES30.GL_DEPTH_TEST);

    boolean tweening = tSun.moving() || L.moving();
    int steps = lite ? 28 : quality == 2 ? 52 : 40;
    boolean filmNow = !lite || raw || ++filmAge > (tweening ? 1 : 2);
    if (filmNow) filmAge = 0;
    boolean volNow = !lite || raw || filmAge == 1 || (filmNow && RT.refFresh);
    if (filmNow) {
      // 1. film: SDF ray march (arch + water reflection + analytic fog), low resolution
      use(pMain); target(RT.ref);
      setCommon();
      f2("uRes", RT.ref.w, RT.ref.h); f3("uCamPos", CAM.pos); m3("uCamRot", refRot); f2("uTanFov", refTanX, refTanY); f1("uYaw", Math.atan2(f0[0], -f0[2]));
      f3("uZen", pc[ZEN]); f3("uMid", pc[MID]); f3("uHor", pc[HOR]); f3("uGlow", pc[GLOW]); f3("uFogCol", pc[FOG]); f3("uWater", pc[WATER]); f3("uRidge", pc[RIDGE]);
      f3("uCloudLit", pc[CL]); f3("uCloudShade", pc[CS]); f1("uStars", raw ? pn[STARS] : 0); f1("uCloudAmt", pn[CLOUD]); f1("uAmb", pn[AMB]); f1("uCaus", pn[CAUS] * sunUp); f1("uWind", T("wave"));
      f3("uPulse", pulse.theta, pulse.amp * L.v, 1.7); f1("uCalm", T("calm"));
      quad();
    }
    if (volNow) {
      // 2. volumetric light on the film (half its resolution) + blur
      use(pVol); target(RT.volA);
      tex("uScene", RT.ref.tex);
      setCommon();
      f2("uOutRes", RT.volA.w, RT.volA.h); f3("uCamPos", CAM.pos); m3("uCamRot", refRot); f2("uTanFov", refTanX, refTanY);
      f1("uSunAmt", pn[SHAFTS] * sunUp); f1("uGlowAmt", pn[GLOWAMT] * 1.15); i1("uSteps", steps);
      quad();
      use(pBlur); target(RT.volB); tex("uTex", RT.volA.tex); f2("uOutRes", RT.volB.w, RT.volB.h); f2("uDir", 1.4 / RT.volA.w, 0); quad();
      use(pBlur); target(RT.volA); tex("uTex", RT.volB.tex); f2("uOutRes", RT.volA.w, RT.volA.h); f2("uDir", 0, 1.4 / RT.volB.h); quad();
    }
    // film colour EMA (+ volumetric light folded in), every frame
    {
      Pair RS = RT.refS;
      double fe = T("filmEma");
      double kE = fe > 0 ? clamp(1 - Math.pow(1 - fe, Math.max(dt, 1 / 240.0) * 60), 0.02, 1) : 1;
      use(pRefs); target(RS.write);
      tex("uCur", RT.ref.tex); tex("uPrev", RS.read.tex); tex("uVol", RT.volA.tex);
      f2("uOutRes", RS.write.w, RS.write.h); f1("uK", RT.refFresh ? 1 : kE);
      quad();
      RS.swap(); RT.refFresh = false;
    }

    int layer = RT.dots.tex;
    double shaftAmt = pn[SHAFTS] * sunUp;
    if (!raw) {
      // 3. fluid: fingers stir it; the sinking / rising sun drags it during theme changes; the crossing pulse (desktop only)
      if (FLD != null) {
        for (Iterator<Map.Entry<Integer, Stir>> it = stirPts.entrySet().iterator(); it.hasNext(); ) {
          Stir q = it.next().getValue();
          double[] here = (q.inside && now - q.last < 80) ? new double[]{q.x, q.y} : null;
          if (here != null && q.prev != null) {
            double dx = here[0] - q.prev[0], dy = here[1] - q.prev[1];
            if (dx != 0 || dy != 0) {
              double boost = 1 + sstep(500, 1e4, Math.hypot(dx, dy) / Math.max(dt, 1e-4));
              double F = FL_FORCE * boost * (reduced ? 0.25 : 1);
              fluidSplat(here[0], here[1], dx * F, dy * F, FL_RADIUS * 50, q.prev[0], q.prev[1]);
            }
          }
          q.prev = here;
          if (q.gone) it.remove();
        }
        if (!reduced && !cam) {
          vptSun = dragFluid(vptSun, sunUp > 0.02 && tSun.moving() ? project(refVP, add(CAM.pos, mul(sunDir, 1000)), OS) : null, 2.2, 150);
          double th = pulse.theta;
          boolean lit = pulse.amp > 0.03 && Math.sin(th) > 0;
          boolean pl = lit && !lite;
          vptPulse = dragFluid(vptPulse, pl ? project(refVP, v3(9.3 * Math.cos(th), 9.3 * Math.sin(th), 1.5), OS) : null, 0.42, 42);
          vptPulse2 = dragFluid(vptPulse2, pl ? project(refVP, v3(9.3 * Math.cos(th), -9.3 * Math.sin(th), 1.5), OS) : null, 0.26, 42);
        }
        stepFluid(dt);
      }
      boolean live = fluidLive();
      int fluidTex = FLD != null ? FLD.vel.read.tex : RT.ref.tex;
      // 4. light volume: sun shafts by day, seam light by night; temporal accumulation + two blurs
      RT LA = RT.lightA, LB = RT.lightB, LR = RT.lightR;
      int lSteps = shaftAmt > 0.001 ? (lite ? 14 : steps) : 0;
      int lNSteps = cSeamSum > 0.001 ? (int) (lite ? Math.max(8, Math.round(T("nSteps") * 0.3)) : Math.round(T("nSteps"))) : 0;
      double lFluidK = live ? 0.25 * kStir : 0, lDrift = reduced ? 0 : time * 0.11;
      double relW = lite ? sstep(0.015, 0.08, parallaxOn ? Math.hypot(ptrX, ptrY) : 0) : 1;
      boolean relight = !cam && T("relight") > 0 && cSeamSum > 0.001 && T("corK") > 0 && relW > 0;
      if (!lite || ++lightAge > 1) {
        lightAge = 0;
        lightPass(LR, false, fluidTex, pos, camRot, shaftAmt, pn[GLOWAMT], lFluidK, lDrift, lSteps, lNSteps);
      } else if (relight && (lightAge == 1 || RT.homeFresh)) {
        lightPass(RT.homeR, true, fluidTex, CAM.pos, refRot, shaftAmt, pn[GLOWAMT], lFluidK, lDrift, lSteps, lNSteps);
      }
      if (relight && !lite) lightPass(RT.homeR, true, fluidTex, CAM.pos, refRot, shaftAmt, pn[GLOWAMT], lFluidK, lDrift, lSteps, lNSteps);
      if (relight) {
        Pair HH = RT.homeH;
        double kH = RT.homeFresh ? 1 : clamp(1 - Math.pow(1 - 0.22, dt * 60), 0.06, 1);
        use(pAcc); target(HH.write); tex("uCur", RT.homeR.tex); tex("uPrev", HH.read.tex); f2("uOutRes", HH.write.w, HH.write.h); f1("uK", kH); quad();
        HH.swap(); RT.homeFresh = false;
        use(pMedblur); target(RT.homeB); tex("uTex", HH.read.tex); f2("uOutRes", LB.w, LB.h); f2("uDir", 1.3 / LA.w, 0); f1("uResolve", 0); quad();
        use(pMedblur); target(RT.homeA); tex("uTex", RT.homeB.tex); f2("uOutRes", LA.w, LA.h); f2("uDir", 0, 1.3 / LB.h); f1("uResolve", 0); quad();
      } else RT.homeFresh = true;
      {
        Pair HL = RT.lightH;
        double kAcc = (RT.lightFresh || cam) ? 1 : clamp(1 - Math.pow(1 - 0.22, dt * 60), 0.06, 1);
        use(pAcc); target(HL.write); tex("uCur", LR.tex); tex("uPrev", HL.read.tex); f2("uOutRes", HL.write.w, HL.write.h); f1("uK", kAcc); quad();
        HL.swap(); RT.lightFresh = false;
        use(pMedblur); target(LB); tex("uTex", HL.read.tex); f2("uOutRes", LB.w, LB.h); f2("uDir", 1.3 / LA.w, 0); f1("uResolve", 0); quad();
        use(pMedblur); target(LA); tex("uTex", LB.tex); f2("uOutRes", LA.w, LA.h); f2("uDir", 0, 1.3 / LB.h); f1("uResolve", 0); quad();
      }
      // particle parameters: a night set and a day set, blended by how bright the sky is
      double light = Math.max(pc[HOR][0], Math.max(pc[HOR][1], pc[HOR][2]));
      double dayness = sstep(0.1, 0.6, light);
      double[] cm = {lerp(pc[HOR][0], pc[SUN][0], 0.35), lerp(pc[HOR][1], pc[SUN][1], 0.35), lerp(pc[HOR][2], pc[SUN][2], 0.35)};
      double cmMax = Math.max(Math.max(cm[0], cm[1]), Math.max(cm[2], 1e-4));
      double causDay = lerp(0.035, 0.5, sstep(0.0, 0.25, light)) * (1 - 0.6 * sstep(0.45, 0.8, light));
      double dayS = sstep(0.02, 0.3, shaftAmt);
      double skyLum = Math.max(Math.max(luminance(pc[ZEN]), luminance(pc[MID])), Math.max(luminance(pc[HOR]), luminance(pc[WATER])));
      float[] refVPf = f32(refVP), viewF = f32(view), projF = f32(proj);

      // 5. medium: the uniformly sampled particles each smear a little blob; blurred four times (touch tier: every other frame, half of them)
      Pair M = RT.med;
      boolean medNow = !lite || ++medAge > 1;
      if (medNow) medAge = medAge > 1000000 ? 1 : 0;
      // dotsBegin: every frame the textures are rebound; uniforms are set once per frame (same program object)
      use(pDot);
      tex("uScene", RT.refS.read.tex); tex("uAux", RT.ref.aux); tex("uFluid", fluidTex); tex("uLightL", RT.lightA.tex); tex("uLightR", RT.homeA.tex);
      setCommon();
      f2("uRefSize", RT.ref.w, RT.ref.h); f2("uRefTan", refTanX, refTanY); f3("uRefPos", CAM.pos); m3("uRefRot", refRot); m4("uRefVP", refVPf);
      m4("uView", viewF); m4("uProj", projF); f3("uCamPos", pos);
      f1("uDRef", D); f1("uFovK", CAM.tanY / Math.tan(27.5 * Math.PI / 180));
      f1("uPointSize", lerp(0.015 * 1.45, 0.034 * 1.25 * 0.7, dayness) * kSize);
      f1("uMaxPointSize", lerp(1.8038 * 1.45, 2.7589 * 1.25 * 0.8, dayness) * kSize);
      f1("uSizeScale", sizeCss * renderScale * 1.0);
      f1("uFluidInfluence", live ? 0.6 * kStir : 0);
      f1("uBrown", reduced ? 0 : kFlow);
      double kp = lerp(0.34, 0.3, dayness);
      f4("uKeep", kp, 1, kp, 1); f1("uSeamGap", 0.02);
      f4("uWat", Math.log(WAT.lo), Math.log(WAT.hi), Math.log(WAT.split), Math.log(WAT.far)); f4("uWatM", WAT.pad, WAT.mA, WAT.mBfar, WAT.mBfoot);
      f1("uBodyGlow", lerp(0.085, 0, dayness) * pn[GLOWAMT]); f1("uMedClamp", lerp(0.3, 1.6, dayness)); f1("uGlitter", lerp(0.8, 0.9, dayness) * T("glitter"));
      f1("uStars", pn[STARS]); f1("uGrain", lerp(2.8, 1.2, dayness)); f1("uGrainBias", lerp(0.0, -0.30, dayness)); f1("uSunGlint", 0.5 * dayness * sunUp); f1("uGlint", (1 - dayness) * T("glint"));
      f1("uSat", lerp(1.2, 1.6, dayness)); f1("uDay", dayness); f1("uNightLift", 1.2);
      f2("uSunShear", sunDir[0] / sunDir[2] * dayS, sunDir[1] / sunDir[2] * dayS);
      f1("uSunAmt", shaftAmt); f1("uGlowAmt", pn[GLOWAMT]); f1("uBeam", 0.45); f1("uFanAmt", FAN_DUST);
      f1("uAper", 1.2 * kDof);
      f1("uDiffSpd", reduced ? 0 : T("diffSpd")); f1("uDiffLen", T("diffLen")); f1("uDiffAxial", T("diffAxial")); f1("uWaterFlow", reduced ? 0 : T("waterFlow"));
      f1("uSwirl", reduced ? 0 : T("swirl")); f1("uSwirlScale", T("swirlScale")); f1("uSwirlSpd", T("swirlSpd")); f1("uDustLit", 0.16 * T("dustLit")); f1("uFilmLin", T("filmLin"));
      f1("uGlowDepth", clamp(T("glowDepth"), 0, 1)); f1("uCorDust", T("corDust") * 3); f1("uDustExtra", BEAM_DUST);
      f1("uFlatNear", clamp(T("flatNear"), 0, 1)); f1("uInLife", clamp(T("inLife"), 0.01, 0.5)); f1("uInTravel", Math.max(T("inTravel"), 0));
      f1("uRelight", relight ? T("relight") * relW : 0); f1("uMEps", T("mEps")); f1("uMMax", Math.max(1, T("mMax"))); f1("uRefOS", OS);
      f1("uSkyLum", skyLum);
      f1("uHaloLo", lerp(0.18, 1.05, dayness)); f1("uHaloHi", lerp(1.1, 1.8, dayness)); f1("uHaloSize", 2.0); f1("uHaloGain", 0.22 * T("dotHalo")); f1("uHaloFold", lite ? 1 : 0);
      f1("uMedGain", lerp(0.94, 0.78, dayness)); f1("uMedSize", 6); f1("uMedW", HDR ? 1 : 0.02);
      f1("uIntro", 1 - Math.pow(1 - intro, 3));
      f1("uCausticsScale", lerp(2, 4.0506, dayness)); f1("uCausticsPower", lerp(10, 6, dayness));
      f3("uCausticsAxisScale", lerp(1, 1.5, dayness), 1, lerp(4, 2, dayness)); f3("uCausticsSpeed", lerp(-0.15, 0, dayness), lerp(-0.1, 0.05, dayness), lerp(-0.2, -0.15, dayness));
      f3("uCausticsColor", lerp(0.5, cm[0] / cmMax, dayness), lerp(0.68, cm[1] / cmMax, dayness), lerp(1.0, cm[2] / cmMax, dayness));
      f1("uCausticsStrength", kCaus * lerp(0.085, 0.5696 * causDay, dayness)); f1("uCausticsMod", kCaus * lerp(1.5, 0, dayness) * T("causMod"));
      f1("uCausticsSparkle", lerp(0.5, 0.08 + 0.17 * sunUp, dayness) * Math.min(kCaus, 1.5) * T("sparkle"));
      GLES30.glBindVertexArray(ptVao);
      if (medNow) {
        target(M.write);
        GLES30.glClearColor(0, 0, 0, 0); GLES30.glClear(GLES30.GL_COLOR_BUFFER_BIT);
        GLES30.glEnable(GLES30.GL_BLEND); GLES30.glBlendFunc(GLES30.GL_ONE, GLES30.GL_ONE);
        f1("uPass", 2);
        GLES30.glDrawArrays(GLES30.GL_POINTS, 0, lite ? ptN0 >> 1 : ptN0);
        GLES30.glDisable(GLES30.GL_BLEND);
        medblur(M.read, M.write.tex, 1.5 / M.read.w, 0, 0);
        medblur(M.write, M.read.tex, 0, 1.5 / M.write.h, 0);
        medblur(M.read, M.write.tex, 1.5 / M.read.w, 0, 0);
        medblur(M.write, M.read.tex, 0, 1.5 / M.write.h, 1);
        // back to the dots program (web dotsBegin(null, T): uniforms persist, textures rebound)
        use(pDot);
        tex("uScene", RT.refS.read.tex); tex("uAux", RT.ref.aux); tex("uFluid", fluidTex); tex("uLightL", RT.lightA.tex); tex("uLightR", RT.homeA.tex);
        GLES30.glBindVertexArray(ptVao);
      }
      // 6. dots: occluding points. The bridge is solid; the rest is solid by day and additive at night
      target(RT.dots);
      GLES30.glClearColor(0, 0, 0, 0);
      GLES30.glDepthMask(true);
      GLES30.glClearDepthf(1); GLES30.glClear(GLES30.GL_COLOR_BUFFER_BIT | GLES30.GL_DEPTH_BUFFER_BIT);
      GLES30.glEnable(GLES30.GL_DEPTH_TEST); GLES30.glDepthFunc(GLES30.GL_LESS);
      GLES30.glEnable(GLES30.GL_BLEND); GLES30.glBlendFunc(GLES30.GL_ONE, GLES30.GL_ONE_MINUS_SRC_ALPHA);
      f1("uPass", 0);
      GLES30.glDrawArrays(GLES30.GL_POINTS, 0, nDots);
      // 7. halo pass (desktop only; the touch tier folds it into the dot itself, uHaloFold)
      if (!lite) {
        GLES30.glDepthMask(false); GLES30.glDepthFunc(GLES30.GL_LEQUAL);
        GLES30.glBlendFunc(GLES30.GL_ONE, GLES30.GL_ONE); GLES30.glColorMask(true, true, true, false);
        f1("uPass", 1);
        GLES30.glDrawArrays(GLES30.GL_POINTS, 0, nDots);
        GLES30.glColorMask(true, true, true, true);
      }
      GLES30.glDepthMask(true); GLES30.glDisable(GLES30.GL_DEPTH_TEST); GLES30.glDisable(GLES30.GL_BLEND);
      // 8. trail (max of decayed previous frame and this frame), dots layer only
      if (kTrail > 0.001 && !reduced && !cam) {
        double camV = Math.hypot(ptrVx, ptrVy) * camPx / CAM_PX0;
        use(pTrail); target(RT.trail.write);
        tex("uCur", RT.dots.tex); tex("uPrev", RT.trail.read.tex); tex("uFluid", fluidTex);
        f2("uOutRes", W, H); f1("uDamp", Math.pow(0.8, clamp(dt * 60, 0.25, 4))); f1("uStrength", kTrail); f1("uCamSup", sstep(0.05, 0.45, camV)); f1("uHasFluid", live ? 1 : 0); f1("uThresh", 0.2);
        quad();
        RT.trail.swap();
        layer = RT.trail.read.tex;
      }
    }
    // 9. bloom
    double tall = lerp(0.55, 1, sstep(0.6, 1.2, (double) W / H));
    double dayLight = sstep(0.1, 0.6, Math.max(pc[HOR][0], Math.max(pc[HOR][1], pc[HOR][2])));
    double lightGain = kLight * lerp(tall, 0.5, dayLight), shade = Math.min(1, 0.62 * kLight) * sstep(0.02, 0.3, shaftAmt);
    RT[] B = RT.bloom;
    use(pPre); target(B[0]);
    compose(layer);
    f2("uOutRes", B[0].w, B[0].h); f2("uSrcTexel", 0.5 / W, 0.5 / H); f1("uThresh", HDR ? 0.95 : 0.8); f1("uKnee", 0.45);
    composeU(lightGain, shade);
    quad();
    for (int i = 1; i < B.length; i++) {
      use(pDown); target(B[i]); tex("uTex", B[i - 1].tex); f2("uOutRes", B[i].w, B[i].h); f2("uSrcTexel", 1.0 / B[i - 1].w, 1.0 / B[i - 1].h); quad();
    }
    GLES30.glEnable(GLES30.GL_BLEND); GLES30.glBlendFunc(GLES30.GL_ONE, GLES30.GL_ONE);
    for (int i = B.length - 1; i > 0; i--) {
      use(pUp); target(B[i - 1]); tex("uTex", B[i].tex); f2("uOutRes", B[i - 1].w, B[i - 1].h); f2("uSrcTexel", 1.0 / B[i].w, 1.0 / B[i].h); quad();
    }
    GLES30.glDisable(GLES30.GL_BLEND);
    // 10. final composite (into our RGBA8 texture instead of the canvas)
    double ie = bootShow || reduced ? 1 : 1 - Math.pow(1 - clamp((now - bootT) / 1400, 0, 1), 3);
    use(pFinal); target(finalRT);
    tex("uBloom", B[0].tex); tex("uFluidDbg", FLD != null ? FLD.vel.read.tex : RT.ref.tex);
    compose(layer);
    f2("uOutRes", W, H); f1("uDbg", 0); f1("uBloomAmt", pn[BLOOM]); f1("uExposure", lerp(0.86, 1.0, ie)); f1("uVignette", pn[VIG] + 0.08);
    f1("uChroma", reduced || lite ? 0 : 0.0005); f1("uChromaAngle", 1.0); f1("uChromaFluid", (!raw && fluidLive()) ? 0.5 : 0);
    f1("uLightChroma", raw ? 0 : T("lightChroma"));
    composeU(lightGain, shade);
    quad();
  }
  private void compose(int layer) {
    tex("uScene", RT.ref.tex); tex("uVol", RT.volA.tex); tex("uDots", layer); tex("uMed", RT.med.write.tex); tex("uLight", RT.lightA.tex);
  }
  private void composeU(double lightGain, double shade) {
    f1("uRaw", raw ? 1 : 0); f1("uOS", OS); f1("uLightGain", lightGain); f1("uLightFront", 0.55); f1("uShade", shade);
  }
  private void medblur(RT dst, int src, double dx, double dy, int resolve) {
    use(pMedblur); target(dst); tex("uTex", src); f2("uOutRes", dst.w, dst.h); f2("uDir", dx, dy); f1("uResolve", resolve); quad();
  }
  private void lightPass(RT dst, boolean home, int fluidTex, double[] camPos, float[] rot, double shaftAmt, double glowAmt,
                         double fluidK, double drift, int sSteps, int nSteps) {
    RT LA = RT.lightA;
    use(pLight); target(dst);
    tex("uFluid", fluidTex);
    setCommon();
    f2("uOutRes", LA.w, LA.h); f3("uCamPos", camPos); m3("uCamRot", rot); f2("uTanFov", CAM.tanX, CAM.tanY); f1("uDRef", CAM.D); f3("uZoom", 0, 0, 1);
    f1("uSunAmt", home ? 0 : shaftAmt); f1("uGlowAmt", glowAmt); f1("uFanAmt", FAN_AMT); f1("uShaft", SHAFT_AMT); f1("uReflK", 0.5);
    f1("uFluidK", fluidK); f1("uDrift", drift); i1("uSteps", home ? 0 : sSteps); i1("uNSteps", nSteps); f1("uFrame", frameNo); f1("uTyn", 0.022 * T("tyn"));
    quad();
  }

  // ---------------------------------------------------------------- BEGIN GENERATED SHADERS (do not edit by hand)
  /**
   * All shaders of the "moondust" wallpaper, copied verbatim from web/public/wallpaper/moondust.js
   * (same constant names, same concatenation), extracted from the JS template literals by a script.
   * Differences from the web source:
   *   - GLSL comments are removed (the web build's ANGLE translator never hands comments to the driver either;
   *     line breaks are kept, so line numbers inside each literal match moondust.js). Read the JS for the notes.
   *   - FS_HEAD has one extra line, "precision highp sampler2D;" (GLSL ES 3.00 fragment samplers default to lowp;
   *     the passes sample RGBA16F scene / depth data, so ask every GLES driver for highp explicitly).
   * No Android dependency (can be loaded on a desktop JVM to dump the sources).
   */
  static final class Sh {
    private Sh() {}

    static final String COMMON = """

#define PI 3.14159265359
const float RM = 9.3;
const float HW = 1.15;
const float HD = 1.5;
const float NB = 17.0;
const float GAP = 0.2;
const float RB = 0.085;
const float DEPTH_SCALE = 512.0;

uniform float uTime;
uniform vec3  uSunDir;
uniform vec3  uSunCol;
uniform float uSeam[16];
uniform float uSeamSum;
uniform vec3  uSeamCol;
uniform float uFogDen;

float hash12(vec2 p){ vec3 p3 = fract(vec3(p.xyx)*0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y)*p3.z); }
float hash13(vec3 p3){ p3 = fract(p3*0.1031); p3 += dot(p3, p3.zyx + 31.32); return fract((p3.x + p3.y)*p3.z); }
float vnoise(vec2 p){
  vec2 i = floor(p); vec2 f = fract(p); vec2 u = f*f*(3.0 - 2.0*f);
  return mix(mix(hash12(i), hash12(i + vec2(1.0, 0.0)), u.x), mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), u.x), u.y);
}
float seamLevel(float k){ int i = int(floor(k + 0.5)) - 1; return (i >= 0 && i < 16) ? uSeam[i] : 0.0; }
float jointIdx(vec2 q){ float th = atan(q.y, q.x); return clamp(floor(th*(NB/PI) + 0.5), 1.0, NB - 1.0); }
float jointDist(vec2 q, float k){ float ph = k*PI/NB; return abs(q.x*sin(ph) - q.y*cos(ph)); }

float fillGate(float lv, float rn){ float f = clamp(lv*1.7, 0.0, 1.25); return 1.0 - smoothstep(f - 0.2, f, rn); }


float occ2D(vec2 q, float soft, float gapW){
  float r = length(q);
  float ring = 1.0 - smoothstep(HW - soft, HW + soft, abs(r - RM));
  if (ring <= 0.0) return 0.0;
  float dj = jointDist(q, jointIdx(q));
  float solid = smoothstep(gapW*0.5 - soft, gapW*0.5 + soft, dj);
  float above = smoothstep(-soft, soft, q.y);
  return ring*solid*above;
}

float sunVis(vec3 p){
  vec3 L = uSunDir;
  if (L.z > -0.05 || p.z < -0.6) return 1.0;
  const float ZE = 0.45;
  float t0 = max((ZE - p.z)/L.z, 0.0);
  float t1 = max((-ZE - p.z)/L.z, 0.0);
  float soft = 0.012 + 0.0032*t1;
  vec2 q0 = p.xy + L.xy*t0, q1 = p.xy + L.xy*t1;
  return 1.0 - max(occ2D(q0, soft, GAP*1.6), occ2D(q1, soft, GAP*1.6));
}
float phaseHG(float c, float g){ float g2 = g*g; return (1.0 - g2)/(12.566*pow(max(1.0 + g2 - 2.0*g*c, 1e-4), 1.5)); }
float fogDensity(vec3 p){
  float y = max(p.y, 0.0);
  vec2 w = vec2(uTime*0.30, uTime*0.11);
  float n = vnoise(p.xz*0.045 + w*0.02)*0.62 + vnoise(p.xz*0.14 - w*0.05 + y*0.12)*0.38;
  float base = exp(-y*0.16);
  float bank = exp(-y*0.8)*0.9*smoothstep(0.32, 0.78, n);

  float zone = mix(0.22, 1.0, exp(-p.z*p.z/(24.0*24.0)));
  return uFogDen*(base + bank)*(0.55 + 0.9*n)*zone;
}

vec3 seamGlow(vec3 p){
  float th = atan(p.y, p.x);
  float k0 = floor(th*(NB/PI));
  vec3 acc = vec3(0.0);
  for (int j = 0; j < 2; j++){
    float k = k0 + float(j);
    float lv = seamLevel(k);
    if (lv < 0.001) continue;
    float ph = k*PI/NB;
    vec2 rad = vec2(cos(ph), sin(ph));
    vec2 d2 = p.xy - rad*RM;
    float along = dot(d2, rad);
    float across = dot(d2, vec2(-rad.y, rad.x));
    float ex = max(abs(along) - HW*0.8, 0.0);
    float dd = across*across + p.z*p.z*0.45 + ex*ex;
    acc += vec3(lv/(1.0 + dd*0.55));
  }
  return uSeamCol*acc;
}

const float FAN_LO = 3.6;
const float FAN_LI = 1.6;
const float FAN_LZ = 3.2;

vec3 tyndall(float rho){ return uSeamCol*mix(vec3(1.0), vec3(0.6, 0.8, 1.12), smoothstep(0.0, 1.3, rho)); }

float fanFall(float al, float z, out float w){
  float ex = max(abs(al - RM) - HW, 0.0), ez = max(abs(z) - HD, 0.0);
  float lr = al < RM ? FAN_LI : FAN_LO;
  w = min(0.28 + 0.07*ex + 0.035*ez, 0.8);
  return sqrt(ex*ex/(lr*lr) + ez*ez/(FAN_LZ*FAN_LZ));
}

vec3 seamFan(vec3 p){
  float th = atan(p.y, p.x);
  float k0 = floor(th*(NB/PI));
  vec3 acc = vec3(0.0);
  for (int j = 0; j < 2; j++){
    float k = k0 + float(j);
    float lv = seamLevel(k);
    if (lv < 0.001) continue;
    float ph = k*PI/NB;
    vec2 rad = vec2(cos(ph), sin(ph));
    float al = dot(p.xy, rad);
    if (al <= 0.0) continue;
    float across = p.x*rad.y - p.y*rad.x;
    float w;
    float rho = fanFall(al, p.z, w);
    acc += tyndall(rho)*(lv*exp(-rho*rho)*exp(-across*across/(w*w)));
  }
  return acc;
}










uniform float uBeamLen;
uniform float uBeamSpread;
uniform float uHaloAmt, uCoreAmt, uBeamAmt;

float seamLv(float k){ return (k >= 1.0 && k <= 16.0) ? min(uSeam[int(k) - 1], 1.3) : 0.0; }

vec2 beamVar(float k){
  float t = uTime;
  float s1 = 0.5 + 0.5*sin(t*(0.16 + 0.041*k) + k*2.37);
  float s2 = 0.5 + 0.5*sin(t*(0.097 + 0.029*k) + k*5.11);
  float a = 0.1 + 1.5*pow(s1*s2, 1.2);
  return vec2(a, 0.45 + 0.55*s1);
}

float cloudShade(float th){
  float t = uTime*0.05;
  return 0.55 + 0.45*(0.5 + 0.5*sin(th*2.3 + t*1.7 + 1.3*sin(th*3.7 - t)))*(0.6 + 0.4*sin(th*5.1 - t*2.3 + 0.7));
}
vec3 seamLight(vec3 p){
  if (uSeamSum < 0.001) return vec3(0.0);
  float r = length(p.xy) + 1e-4;
  float th = atan(p.y, p.x);
  float c = th*(NB/PI);
  float k0 = floor(c), fk = c - k0;
  float dr = max(abs(r - RM) - HW, 0.0), dz = max(abs(p.z) - HD, 0.0);
  float dt = length(vec2(dr, dz));
  float lvA = mix(seamLv(k0), seamLv(k0 + 1.0), smoothstep(0.0, 1.0, fk))*cloudShade(th);
  float rim = lvA/(1.0 + dt*dt*2.4)*exp(-dt*dt/14.0);
  float soft = lvA/(1.0 + dt*dt*0.18)*exp(-dt*dt/46.0)*(r > RM ? 1.0 : 0.35);
  float avg = uSeamSum/16.0;
  float dIn = max(RM - HW - r, 0.0);
  float core = avg*(0.5*exp(-dIn*dIn/3.2) + 0.035)*step(r, RM - HW + 0.01)*exp(-dz*dz/4.0);
  float beam = 0.0;
  for (int j = 0; j < 2; j++){
    float k = k0 + float(j);
    float lv = seamLv(k);
    if (lv < 0.002) continue;
    float ph = k*PI/NB;
    vec2 rad = vec2(cos(ph), sin(ph));
    float al = dot(p.xy, rad);
    if (al <= 0.0) continue;
    float across = p.x*rad.y - p.y*rad.x;
    float out_ = al - (RM + HW), in_ = (RM - HW) - al;
    float ex = max(max(out_, in_), 0.0);
    vec2 bv = beamVar(k);
    float L = out_ > 0.0 ? uBeamLen*bv.y : 1.6;
    float w = 0.2 + uBeamSpread*ex + 0.06*dz;
    float ezL = 1.4 + 0.22*ex;
    beam += lv*bv.x*sqrt(0.2/w)*exp(-across*across/(w*w))*exp(-ex*ex/(L*L))*exp(-dz*dz/(ezL*ezL));
  }

  vec3 warm = uSeamCol*vec3(1.03, 1.0, 0.95), cool = uSeamCol*vec3(0.96, 0.98, 1.0);
  float gate = smoothstep(0.0, 0.3, dt);
  return (warm*(beam*uBeamAmt + rim*uHaloAmt) + mix(warm, cool, smoothstep(0.0, 5.0, dt))*(soft*uHaloAmt*0.55) + cool*(core*uCoreAmt))*gate;
}




uniform highp sampler3D uNoise3;
uniform float uMistFlow;
uniform float uMistContrast;
uniform float uMistScale;
uniform float uMistLo;

vec2 mistOct(vec3 q, float wa, float wb){
  vec2 a = texture(uNoise3, q).rg;
  if (uMistLo > 0.5) return 0.5 + (a - 0.5)*sqrt(wa*wa + wb*wb);
  return a*wa + texture(uNoise3, q*2.63 + 0.31).rg*wb;
}
vec3 outward(vec3 p){
  float r = length(p.xy) + 1e-4;
  vec3 d = vec3(p.xy/r*(r - RM), p.z);
  return d/(length(d) + 1.2);
}


float mistRay(vec3 p){
  const float T = 5.0;
  float r = length(p.xy) + 1e-4;
  float a = r - RM, b = atan(p.y, p.x)*RM, c = p.z;
  float t = uTime/T;
  float f0 = fract(t), f1 = fract(t + 0.5);
  vec3 vel = vec3(a/(abs(a) + 1.0), 0.0, 0.55*c/(abs(c) + 1.5))*(uMistFlow*T);
  vec3 S = vec3(uMistScale*3.3, uMistScale, uMistScale*6.0);
  vec3 drift = vec3(0.0, uTime*0.045, 0.0);
  vec3 q0 = (vec3(a, b, c) - vel*f0 + drift)/S + vec3(0.37, 0.11, 0.53)*floor(t);
  vec3 q1 = (vec3(a, b, c) - vel*f1 + drift)/S + vec3(0.29, 0.61, 0.17)*floor(t + 0.5) + 0.5;
  float w0 = 1.0 - abs(2.0*f0 - 1.0);
  vec2 n0 = mistOct(q0, 0.62, 0.38);
  vec2 n1 = mistOct(q1, 0.62, 0.38);
  vec2 n = n0*w0 + n1*(1.0 - w0);
  float m = 0.5 + (mix(n.r, n.g, 0.5) - 0.5)/sqrt(w0*w0 + (1.0 - w0)*(1.0 - w0));
  return max(mix(1.0, smoothstep(0.25, 0.8, m)*2.0, uMistContrast), 0.0);
}







uniform vec3 uHome;
uniform float uCorK;
uniform float uCorMax;
uniform float uCorSide;

vec2 corFoot(vec3 w){ return uHome.xy + (w.xy - uHome.xy)*(uHome.z/(uHome.z - w.z)); }
float corDr(vec2 q){ return max(length(q) - (RM + HW), 0.0); }
float corZ(float dr){ return uCorK > 0.0 ? uCorMax*(1.0 - exp(-uCorK*dr/uCorMax)) : 0.0; }
vec3 corOnRay(vec2 q, float z){ return vec3(uHome.xy + (q - uHome.xy)*((uHome.z - z)/uHome.z), z); }

vec3 corUndo(vec3 w){ if (uCorK <= 0.0) return w; vec2 q = corFoot(w); return corOnRay(q, w.z - corZ(corDr(q))); }

vec3 corDo(vec3 w0){ if (uCorK <= 0.0) return w0; vec2 q = corFoot(w0); return corOnRay(q, w0.z + corZ(corDr(q))); }

float mist(vec3 p){
  const float T = 6.0;
  float a = uTime/T;
  float f0 = fract(a), f1 = fract(a + 0.5);
  vec3 v = outward(p)*(uMistFlow*T);
  vec3 drift = vec3(uTime*0.05, uTime*0.012, -uTime*0.03);
  vec3 q0 = (p - v*f0 + drift)/11.0 + vec3(0.37, 0.11, 0.53)*floor(a);
  vec3 q1 = (p - v*f1 + drift)/11.0 + vec3(0.29, 0.61, 0.17)*floor(a + 0.5) + 0.5;
  float w0 = 1.0 - abs(2.0*f0 - 1.0);
  vec2 n0 = mistOct(q0, 0.68, 0.32);
  vec2 n1 = mistOct(q1, 0.68, 0.32);
  vec2 n = n0*w0 + n1*(1.0 - w0);

  float m = 0.5 + (mix(n.r, n.g, 0.45) - 0.5)/sqrt(w0*w0 + (1.0 - w0)*(1.0 - w0));
  float k = mix(1.0, smoothstep(0.22, 0.82, m)*1.9, uMistContrast);
  return max(k, 0.0);
}
""";

    static final String FS_HEAD = """
#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
vec4 mdFin(vec4 v, vec4 f){ return all(lessThan(abs(v), vec4(6e4))) ? v : f; }
vec3 mdFin(vec3 v, vec3 f){ return all(lessThan(abs(v), vec3(6e4))) ? v : f; }
""";

    static final String VS_QUAD = """
#version 300 es
in vec2 aPos;
void main(){ gl_Position = vec4(aPos, 0.0, 1.0); }
""";

    private static final String FS_MAIN_2 = """

uniform vec2 uRes;
uniform vec3 uCamPos;
uniform mat3 uCamRot;
uniform vec2 uTanFov;
uniform float uYaw;
uniform vec3 uZen, uMid, uHor, uGlow, uFogCol, uWater, uRidge, uCloudLit, uCloudShade;
uniform float uStars, uCloudAmt, uAmb, uCaus, uWind;
uniform vec3 uPulse;
uniform float uCalm;
layout(location = 0) out vec4 fragColor;
layout(location = 1) out vec4 fragAux;

const vec3 BMIN = vec3(-RM - HW - 0.12, -0.3, -HD - 0.12);
const vec3 BMAX = vec3( RM + HW + 0.12, RM + HW + 0.12, HD + 0.12);


vec3 sky(vec3 rd){
  float e = rd.y;
  float eh = max(e, 0.0);
  vec3 col = mix(uHor, uMid, smoothstep(0.0, 0.11, eh));
  col = mix(col, uZen, smoothstep(0.05, 0.42, eh));
  vec2 sxz = normalize(uSunDir.xz + vec2(1e-5));
  vec2 rxz = normalize(rd.xz + vec2(1e-5));
  float az = max(dot(rxz, sxz), 0.0);
  col += uGlow*(pow(az, 5.0)*exp(-eh*7.0) + 1.6*pow(az, 60.0)*exp(-eh*22.0));
  float cs = dot(rd, uSunDir);
  float cp = max(cs, 0.0);
  col += uSunCol*(0.02*pow(cp, 16.0) + 0.13*pow(cp, 320.0));

  if (uCloudAmt > 0.001 && e > 0.0){
    vec2 cpq = rd.xz/(e + 0.06);
    cpq = cpq*vec2(0.32, 0.85) + vec2(uTime*0.006, 0.0);
    float cn = vnoise(cpq*0.9)*0.55 + vnoise(cpq*2.1 + 3.1)*0.3 + vnoise(cpq*5.3 - 1.7)*0.15;
    float cm = smoothstep(0.5, 0.84, cn)*smoothstep(0.015, 0.13, e)*(1.0 - smoothstep(0.42, 0.85, e));
    vec3 cc = mix(uCloudShade, uCloudLit, pow(clamp(cs*0.5 + 0.5, 0.0, 1.0), 3.0));
    col = mix(col, cc, cm*uCloudAmt);
  }

  if (uStars > 0.001 && e > -0.01){
    vec3 sp = rd*230.0;
    vec3 ci = floor(sp);
    float h = hash13(ci);
    if (h > 0.982){
      vec3 o = vec3(hash13(ci + 17.1), hash13(ci + 31.7), hash13(ci + 47.3)) - 0.5;
      float d = length(fract(sp) - 0.5 - o*0.6);
      float b = (h - 0.982)/0.018;
      float tw = 0.62 + 0.38*sin(uTime*(0.7 + 2.4*hash13(ci + 5.3)) + h*80.0);
      col += vec3(0.93, 0.95, 1.0)*(1.0 - smoothstep(0.0, 0.15, d))*b*b*tw*uStars*smoothstep(0.0, 0.22, e)*1.5;
    }
  }

  float phi = atan(rd.x, -rd.z) - uYaw;
  float m = smoothstep(0.12, 0.34, abs(phi));
  if (m > 0.0){
    float aa = 0.0011;
    float h1 = ((vnoise(vec2(phi*7.0, 1.3))*0.7 + vnoise(vec2(phi*21.0, 4.1))*0.3)*0.017 - 0.003)*m;
    if (h1 > 0.0) col = mix(col, mix(uHor, uRidge, 0.42), 1.0 - smoothstep(h1 - aa, h1 + aa, e));
    float h2 = ((vnoise(vec2(phi*4.3, 7.7))*0.65 + vnoise(vec2(phi*15.0, 2.2))*0.35)*0.0085 - 0.0012)*m;
    if (h2 > 0.0) col = mix(col, mix(uHor, uRidge, 0.78), 1.0 - smoothstep(h2 - aa, h2 + aa, e));
  }
  return col;
}


float archSDF(vec3 p){
  float r = length(p.xy);
  float k = jointIdx(p.xy);
  float dj = jointDist(p.xy, k);
  vec3 q = vec3(abs(r - RM) - HW, abs(p.z) - HD, GAP*0.5 - dj) + RB;
  return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0) - RB;
}
vec2 boxHit(vec3 ro, vec3 rd){
  vec3 inv = 1.0/rd;
  vec3 t0 = (BMIN - ro)*inv, t1 = (BMAX - ro)*inv;
  vec3 tn = min(t0, t1), tf = max(t0, t1);
  return vec2(max(max(tn.x, tn.y), tn.z), min(min(tf.x, tf.y), tf.z));
}
float traceArch(vec3 ro, vec3 rd, float tmax, float toff, float pixAng, out float eT, out float cov){
  eT = -1.0; cov = 0.0;
  vec2 b = boxHit(ro, rd);
  if (b.x > b.y || b.y < 0.0) return -1.0;
  float t = max(b.x, 0.0);
  float tend = min(b.y, tmax);
  float best = 1e9;
  for (int i = 0; i < 120; i++){
    if (t > tend) break;
    float d = archSDF(ro + rd*t);
    float fp = (t + toff)*pixAng;
    if (d < 0.2*fp) return t;
    float rr = d/fp;
    if (rr < best){ best = rr; eT = t; }
    t += max(d*0.92, 0.002);
  }
  cov = 1.0 - smoothstep(0.2, 1.0, best);
  return -1.0;
}
vec3 archNormal(vec3 p){
  const float h = 0.0025;
  const vec2 k = vec2(1.0, -1.0);
  return normalize(k.xyy*archSDF(p + k.xyy*h) + k.yyx*archSDF(p + k.yyx*h) + k.yxy*archSDF(p + k.yxy*h) + k.xxx*archSDF(p + k.xxx*h));
}
float archAO(vec3 p, vec3 n){
  float occ = 0.0, sca = 1.0;
  for (int i = 0; i < 5; i++){
    float h = 0.03 + 0.24*float(i)/4.0;
    occ += (h - archSDF(p + h*n))*sca;
    sca *= 0.82;
  }
  return clamp(1.0 - 1.9*occ, 0.0, 1.0);
}
float vnoise3(vec3 p){
  vec3 i = floor(p); vec3 f = fract(p); vec3 u = f*f*(3.0 - 2.0*f);
  float a = mix(mix(hash13(i), hash13(i + vec3(1,0,0)), u.x), mix(hash13(i + vec3(0,1,0)), hash13(i + vec3(1,1,0)), u.x), u.y);
  float b = mix(mix(hash13(i + vec3(0,0,1)), hash13(i + vec3(1,0,1)), u.x), mix(hash13(i + vec3(0,1,1)), hash13(i + vec3(1,1,1)), u.x), u.y);
  return mix(a, b, u.z);
}
float caustic(vec2 p, float t){
  vec2 q = p;
  float acc = 0.0;
  for (int i = 0; i < 3; i++){
    float fi = float(i);
    q += vec2(sin(q.y*1.3 + t*(0.7 + 0.2*fi) + fi*1.7), cos(q.x*1.1 - t*(0.6 + 0.15*fi) + fi*2.3))*0.6;
    acc += abs(sin(q.x + q.y*0.7));
  }
  acc /= 3.0;
  return pow(1.0 - acc, 6.0)*3.0;
}
vec3 shadeArch(vec3 p, vec3 rd, bool hq){
  vec3 n = archNormal(p);
  float r = length(p.xy);
  float th = atan(p.y, p.x);
  float c = th*(NB/PI);
  float blk = clamp(floor(c), 0.0, NB - 1.0);

  float bh = hash12(vec2(blk*7.31, 1.7));
  vec3 alb = mix(vec3(0.40, 0.385, 0.36), vec3(0.47, 0.455, 0.43), bh);
  float g1 = hq ? vnoise3(p*1.3)*0.6 + vnoise3(p*4.6)*0.4 : 0.5;
  alb *= 0.88 + 0.22*g1;
  float streak = vnoise(vec2((p.x + p.z)*2.8, p.y*0.16 + blk*3.1));
  alb *= 0.95 + 0.08*streak;
  alb *= mix(0.72, 1.0, smoothstep(0.0, 0.7, p.y));
  float ao = hq ? archAO(p, n) : 0.82;

  vec3 skyA = mix(uHor, uZen, 0.5 + 0.5*n.y);
  vec3 bounce = mix(uHor, uWater, 0.35)*0.8;
  vec3 amb = mix(bounce, skyA, smoothstep(-0.7, 0.5, n.y))*uAmb;
  vec3 col = alb*amb*ao;
  col += alb*uSunCol*max(dot(n, uSunDir), 0.0)*0.75;
  float rim = pow(1.0 - clamp(dot(n, -rd), 0.0, 1.0), 3.0)*pow(clamp(dot(rd, uSunDir)*0.5 + 0.5, 0.0, 1.0), 8.0);
  col += uSunCol*rim*0.22*ao;

  float down = clamp(-n.y, 0.0, 1.0);
  if (down > 0.05 && uCaus > 0.001){
    float cs = caustic(p.xz*0.55 + vec2(0.0, p.y*0.25), uTime*0.45);
    col += alb*uHor*cs*down*uCaus*exp(-p.y*0.11)*ao;
  }

  if (uSeamSum > 0.001){
    float k0 = floor(c), k1 = k0 + 1.0;
    float s0 = seamLevel(k0), s1 = seamLevel(k1);
    float rn = (r - (RM - HW))/(2.0*HW);
    float d0 = jointDist(p.xy, k0) - GAP*0.5;
    float d1 = jointDist(p.xy, k1) - GAP*0.5;
    float f0 = fillGate(s0, rn), f1 = fillGate(s1, rn);
    float zin = 1.0 - smoothstep(HD*0.5, HD + 0.06, abs(p.z));
    vec3 e = uSeamCol*(s0*f0*exp(-max(d0, 0.0)*26.0) + s1*f1*exp(-max(d1, 0.0)*26.0))*(0.3 + 0.7*zin)*0.85;
    e += uSeamCol*alb*(s0*f0*exp(-max(d0, 0.0)*1.5) + s1*f1*exp(-max(d1, 0.0)*1.5))*0.10*(0.4 + 0.6*zin);
    float dth = (th - uPulse.x)*RM;
    e += uSeamCol*alb*uPulse.y*exp(-dth*dth/(uPulse.z*uPulse.z))*0.14;
    col += e;
  }
  return col;
}
float tentInt(float s, float h){
  if (s <= -h) return 0.0;
  if (s >= h) return h;
  if (s < 0.0) return (s + h)*(s + h)/(2.0*h);
  return h - (h - s)*(h - s)/(2.0*h);
}

vec3 seamSheets(vec3 ro, vec3 rd, float tmax){
  if (uSeamSum < 0.001 || abs(rd.z) < 1e-4) return vec3(0.0);
  float ta = (HD - ro.z)/rd.z, tb = (-HD - ro.z)/rd.z;
  float t0 = max(min(ta, tb), 0.0), t1 = min(max(ta, tb), tmax);
  if (t1 <= t0) return vec3(0.0);
  vec2 b = boxHit(ro, rd);
  if (b.x > b.y || b.y < 0.0) return vec3(0.0);
  const float h = GAP*0.5;
  float acc = 0.0;
  for (int i = 1; i < 17; i++){
    float lv = uSeam[i - 1];
    if (lv < 0.002) continue;
    float ph = float(i)*PI/NB;
    vec2 nrm = vec2(sin(ph), -cos(ph));
    vec2 dir = vec2(cos(ph), sin(ph));
    float sa = dot(ro.xy + rd.xy*t0, nrm), sb = dot(ro.xy + rd.xy*t1, nrm);
    if ((sa > h && sb > h) || (sa < -h && sb < -h)) continue;
    float tm = abs(sb - sa) > 1e-5 ? mix(t0, t1, clamp(-sa/(sb - sa), 0.0, 1.0)) : 0.5*(t0 + t1);
    vec3 q = ro + rd*tm;
    float rr = dot(q.xy, dir);
    float rn = (rr - (RM - HW))/(2.0*HW);
    if (rr < 0.0 || rn < 0.0 || rn > 1.0) continue;
    float prof = pow(clamp(sin(PI*rn), 0.0, 1.0), 0.8);
    float I = abs(sb - sa) > 1e-5 ? (tentInt(sb, h) - tentInt(sa, h))/(sb - sa)*(t1 - t0) : max(0.0, 1.0 - abs(sa)/h)*(t1 - t0);
    acc += lv*fillGate(lv, rn)*prof*I;
  }
  return uSeamCol*acc*1.15;
}


float fogT(vec3 ro, vec3 rd, float t){
  const float b = 0.16;
  float base = uFogDen*exp(-b*ro.y);
  float k = b*rd.y;
  float amt = abs(k) < 1e-4 ? base*t : base*(1.0 - exp(-k*t))/k;
  return exp(-amt);
}

vec3 sunDisk(vec3 ro, vec3 rd){
  float cs = dot(rd, uSunDir);
  float d = smoothstep(0.99988, 0.99994, cs)*smoothstep(-0.0035, 0.0035, rd.y);
  if (d <= 0.0) return vec3(0.0);
  return uSunCol*d*3.6*pow(fogT(ro, rd, 1000.0), 0.3);
}
vec3 applyFog(vec3 col, vec3 ro, vec3 rd, float t){
  float T = fogT(ro, rd, t);
  float sd = max(dot(rd, uSunDir), 0.0);
  vec3 fc = uFogCol + uSunCol*(0.07*pow(sd, 6.0));
  return mix(fc, col, T);
}


vec3 waterNormal(vec2 xz, float fp){
  float t = uTime;
  vec2 g = vec2(0.0);
  float gn = vnoise(xz*vec2(0.022, 0.045) + vec2(t*0.04, -t*0.025))*0.7 + vnoise(xz*vec2(0.06, 0.11) - vec2(t*0.03, t*0.05))*0.3;

  float gust = 0.07 + 1.0*smoothstep(0.42, 0.9, gn);
  for (int i = 0; i < 8; i++){
    float fi = float(i);
    float L = 15.0*pow(0.62, fi);
    float lod = clamp(L/(4.0*fp) - 0.25, 0.0, 1.0);
    if (lod <= 0.0) break;
    float a = (hash12(vec2(fi, 3.7)) - 0.5)*1.6;
    vec2 d = vec2(sin(a), cos(a));
    float k = 6.28318/L;
    float w = sqrt(9.81*k)*0.32;
    float A = 0.0017*pow(L, 0.8);
    float ph = dot(d, xz)*k - w*t + fi*2.17;
    g += d*(A*k*cos(ph))*lod*mix(gust, 0.38, fi/7.0);
  }
  g *= uWind;
  for (int s = 0; s < 2; s++){
    vec2 f = vec2(s == 0 ? -RM : RM, 0.0);
    vec2 dv = xz - f;
    vec2 ex = vec2(max(abs(dv.x) - HW, 0.0), max(abs(dv.y) - HD, 0.0))*sign(dv);
    float d = length(ex) + 1e-3;
    float ph = d*4.2 - t*1.4;
    g += (ex/d)*(0.05*exp(-d*0.4)*cos(ph))*clamp(0.25/fp, 0.0, 1.0);
  }
  return normalize(vec3(-g.x, 1.0, -g.y));
}



bool calmArch(vec3 p, vec3 rd, out float tc){
  vec3 rr = vec3(rd.x, -rd.y, rd.z);
  tc = 0.0;
  if (rr.z > -1e-4) return false;
  for (int f = 0; f < 2; f++){
    float t = ((f == 0 ? HD : -HD) - p.z)/rr.z;
    if (t <= 0.0) continue;
    vec2 q = p.xy + rr.xy*t;
    if (q.y > 0.0 && abs(length(q) - RM) < HW){ tc = t; return true; }
  }
  return false;
}
vec3 shadeWater(vec3 ro, vec3 rd, float t, float pixAng, out float tVirt, out float hitArch){
  vec3 p = ro + rd*t;
  float fp = t*pixAng/max(abs(rd.y), 0.03);
  vec3 n = waterNormal(p.xz, fp);
  vec3 rr = reflect(rd, n);
  rr.y = abs(rr.y) + 0.0008;
  rr = normalize(rr);
  float cosi = clamp(dot(n, -rd), 0.0, 1.0);
  float F = 0.02 + 0.98*pow(1.0 - cosi, 5.0);
  F = mix(F, 1.0, 0.14);
  float eT, cov;
  float tA = traceArch(p, rr, 400.0, t, pixAng, eT, cov);
  vec3 refl;
  if (tA > 0.0){
    refl = applyFog(shadeArch(p + rr*tA, rr, false) + seamSheets(p, rr, tA), p, rr, tA);
    tVirt = t + tA; hitArch = 1.0;
  } else {
    refl = applyFog(sky(rr) + seamSheets(p, rr, 1e4), p, rr, 1000.0) + sunDisk(p, rr);
    tVirt = t + 1000.0; hitArch = 0.0;
    if (cov > 0.0){
      refl = mix(refl, applyFog(shadeArch(p + rr*eT, rr, false), p, rr, eT), cov);
      if (cov > 0.5){ tVirt = t + eT; hitArch = 1.0; }
    }
  }
  if (uCalm > 0.5){ float tc; bool h = calmArch(p, rd, tc); tVirt = t + (h ? tc : 1000.0); hitArch = h ? 1.0 : 0.0; }
  float dAr = archSDF(vec3(p.x, 0.25, p.z));
  float cont = smoothstep(0.0, 2.4, dAr);
  vec3 col = mix(uWater, refl, F);
  col *= mix(0.74, 1.0, cont);
  return col;
}

void main(){
  vec2 ndc = gl_FragCoord.xy/uRes*2.0 - 1.0;
  vec3 rd = normalize(uCamRot*vec3(ndc.x*uTanFov.x, ndc.y*uTanFov.y, -1.0));
  vec3 ro = uCamPos;
  float pixAng = 2.0*uTanFov.y/uRes.y;
  float tW = rd.y < -1e-4 ? -ro.y/rd.y : 1e9;
  float eT, cov;
  float tA = traceArch(ro, rd, min(tW, 600.0), 0.0, pixAng, eT, cov);
  vec3 col; float tHit;

  float tVirt, kind;
  if (tA > 0.0){
    col = applyFog(shadeArch(ro + rd*tA, rd, true) + seamSheets(ro, rd, tA), ro, rd, tA);
    tHit = tA; tVirt = tA; kind = 1.0;
  } else {
    vec3 bg;
    if (tW < 1e8){
      float tv, ha;
      bg = shadeWater(ro, rd, tW, pixAng, tv, ha);
      tHit = tW; tVirt = tv; kind = 2.0 + ha;
    } else { bg = sky(rd); tHit = 1000.0; tVirt = 1000.0; kind = 0.0; }
    bg = applyFog(bg + seamSheets(ro, rd, tHit), ro, rd, tHit);
    if (tHit > 999.0) bg += sunDisk(ro, rd);
    if (cov > 0.0){
      vec3 ac = applyFog(shadeArch(ro + rd*eT, rd, false), ro, rd, eT);
      bg = mix(bg, ac, cov);
      if (cov > 0.5){ tHit = eT; tVirt = eT; kind = 1.0; }
    }
    col = bg;
  }
  fragColor = vec4(max(col, 0.0), tHit/DEPTH_SCALE);
  float e = clamp(log2(1.0 + min(tVirt, 2000.0))/11.0, 0.0, 1.0)*255.0;
  fragAux = vec4(floor(e)/255.0, fract(e), kind/4.0, 1.0);
}
""";
    static final String FS_MAIN = FS_HEAD + COMMON + FS_MAIN_2;

    private static final String FS_VOL_2 = """

uniform sampler2D uScene;
uniform vec2 uOutRes;
uniform vec3 uCamPos;
uniform mat3 uCamRot;
uniform vec2 uTanFov;
uniform float uSunAmt, uGlowAmt;
uniform int uSteps;
out vec4 fragColor;
void main(){
  vec2 uv = gl_FragCoord.xy/uOutRes;
  vec2 ndc = uv*2.0 - 1.0;
  vec3 rd = normalize(uCamRot*vec3(ndc.x*uTanFov.x, ndc.y*uTanFov.y, -1.0));
  vec3 ro = uCamPos;
  float tHit = texture(uScene, uv).a*DEPTH_SCALE;
  float tEnd = min(tHit, 150.0);
  float N = float(uSteps);
  float jit = fract(52.9829189*fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  float dt = tEnd/N;
  float ph = phaseHG(dot(rd, uSunDir), 0.72);
  vec3 acc = vec3(0.0);
  float T = 1.0;
  for (int i = 0; i < 64; i++){
    if (i >= uSteps) break;
    float t = (float(i) + jit)*dt;
    vec3 p = ro + rd*t;
    float den = fogDensity(p);
    vec3 S = vec3(0.0);
    if (uSunAmt > 0.001) S += uSunCol*(sunVis(p)*ph*uSunAmt*2.2);
    if (uSeamSum > 0.001) S += seamGlow(p)*uGlowAmt;
    acc += T*den*S*dt;
    T *= exp(-den*dt*0.6);
  }
  fragColor = vec4(acc, 1.0);
}
""";
    static final String FS_VOL = FS_HEAD + COMMON + FS_VOL_2;

    private static final String FS_BLUR_1 = """

uniform sampler2D uTex;
uniform vec2 uOutRes;
uniform vec2 uDir;
out vec4 fragColor;
void main(){
  vec2 uv = gl_FragCoord.xy/uOutRes;
  vec3 s = texture(uTex, uv).rgb*0.227027;
  s += (texture(uTex, uv + uDir*1.3846).rgb + texture(uTex, uv - uDir*1.3846).rgb)*0.3162162;
  s += (texture(uTex, uv + uDir*3.2308).rgb + texture(uTex, uv - uDir*3.2308).rgb)*0.0702703;
  fragColor = vec4(s, 1.0);
}
""";
    static final String FS_BLUR = FS_HEAD + FS_BLUR_1;

    static final String COMPOSE = """

uniform sampler2D uScene, uVol, uDots, uMed, uLight;
uniform float uRaw, uOS, uLightGain, uLightFront, uShade;
vec3 compose(vec2 uv){
  if (uRaw > 0.5){ vec2 r = (uv - 0.5)/uOS + 0.5; return texture(uScene, r).rgb + texture(uVol, r).rgb; }
  vec4 d = texture(uDots, uv);
  vec4 l4 = texture(uLight, uv);
  vec3 l = l4.rgb*uLightGain;

  float sh = mix(1.0, l4.a, uShade);
  return (texture(uMed, uv).rgb*(1.0 - d.a) + d.rgb)*sh + l*(1.0 - d.a*(1.0 - uLightFront));
}
""";

    private static final String FS_PRE_2 = """

uniform vec2 uOutRes, uSrcTexel;
uniform float uThresh, uKnee;
out vec4 fragColor;
vec3 f(vec2 uv){ return compose(uv); }
void main(){
  vec2 uv = gl_FragCoord.xy/uOutRes;
  vec2 o = uSrcTexel;


  vec3 c = mdFin(f(uv), vec3(0.0));
  float br = max(c.r, max(c.g, c.b));
  float rq = clamp(br - uThresh + uKnee, 0.0, 2.0*uKnee);
  rq = rq*rq/(4.0*uKnee + 1e-4);
  float w = max(rq, br - uThresh)/max(br, 1e-4);
  fragColor = vec4(c*w, 1.0);
}
""";
    static final String FS_PRE = FS_HEAD + COMPOSE + FS_PRE_2;

    private static final String FS_DOWN_1 = """

uniform sampler2D uTex;
uniform vec2 uOutRes, uSrcTexel;
out vec4 fragColor;
void main(){
  vec2 uv = gl_FragCoord.xy/uOutRes;
  vec2 o = uSrcTexel;
  vec3 s = texture(uTex, uv).rgb*4.0;
  s += texture(uTex, uv - o).rgb + texture(uTex, uv + o).rgb;
  s += texture(uTex, uv + vec2(o.x, -o.y)).rgb + texture(uTex, uv - vec2(o.x, -o.y)).rgb;
  fragColor = vec4(s/8.0, 1.0);
}
""";
    static final String FS_DOWN = FS_HEAD + FS_DOWN_1;

    private static final String FS_UP_1 = """

uniform sampler2D uTex;
uniform vec2 uOutRes, uSrcTexel;
out vec4 fragColor;
void main(){
  vec2 uv = gl_FragCoord.xy/uOutRes;
  vec2 o = uSrcTexel*0.5;
  vec3 s = texture(uTex, uv + vec2(-o.x*2.0, 0.0)).rgb;
  s += texture(uTex, uv + vec2(-o.x, o.y)).rgb*2.0;
  s += texture(uTex, uv + vec2(0.0, o.y*2.0)).rgb;
  s += texture(uTex, uv + vec2(o.x, o.y)).rgb*2.0;
  s += texture(uTex, uv + vec2(o.x*2.0, 0.0)).rgb;
  s += texture(uTex, uv + vec2(o.x, -o.y)).rgb*2.0;
  s += texture(uTex, uv + vec2(0.0, -o.y*2.0)).rgb;
  s += texture(uTex, uv + vec2(-o.x, -o.y)).rgb*2.0;
  fragColor = vec4(s/12.0, 1.0);
}
""";
    static final String FS_UP = FS_HEAD + FS_UP_1;

    private static final String FS_FINAL_2 = """

uniform sampler2D uBloom, uFluidDbg;
uniform vec2 uOutRes;
uniform float uBloomAmt, uExposure, uVignette, uDbg, uChroma, uChromaAngle, uChromaFluid, uLightChroma;
out vec4 fragColor;
float hash(vec2 p){ vec3 p3 = fract(vec3(p.xyx)*0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y)*p3.z); }
vec3 neutral(vec3 c){
  const float sc = 0.76;
  const float ds = 0.15;
  float peak = max(c.r, max(c.g, c.b));
  if (peak < sc) return c;
  const float d = 1.0 - sc;
  float np = 1.0 - d*d/(peak + d - sc);
  c *= np/peak;
  float g = 1.0 - 1.0/(ds*(peak - np) + 1.0);
  return mix(c, vec3(np), g);
}
vec3 toSrgb(vec3 c){
  c = clamp(c, 0.0, 1.0);
  return mix(c*12.92, 1.055*pow(c, vec3(1.0/2.4)) - 0.055, step(0.0031308, c));
}
void main(){
  vec2 uv = gl_FragCoord.xy/uOutRes;
  vec3 c = compose(uv);

  float chroma = 0.0;
  if (uChroma > 0.0) chroma = uChroma*(1.0 + clamp(length(texture(uFluidDbg, uv).xy)*uChromaFluid, 0.0, 2.0));
  if (chroma > 0.0001 && uRaw < 0.5){
    vec2 cc = uv - 0.5;
    float cr = length(cc);
    vec2 dir = cr > 0.00001 ? cc/cr : vec2(0.0);
    float ca = cos(uChromaAngle), sa = sin(uChromaAngle);
    dir = vec2(dir.x*ca - dir.y*sa, dir.x*sa + dir.y*ca);
    vec2 off = dir*chroma*(cr + 0.15)*smoothstep(0.0, 0.05, cr);
    c = vec3(compose(clamp(uv + off, vec2(0.0), vec2(1.0))).r, c.g, compose(clamp(uv - off, vec2(0.0), vec2(1.0))).b);
  }

  if (uLightChroma > 0.0001 && uRaw < 0.5){
    vec2 cc = uv - 0.5;
    float cr = length(cc);
    vec2 dir = cr > 0.00001 ? cc/cr : vec2(0.0);
    vec2 off = dir*uLightChroma*(cr + 0.15);
    vec3 l0 = texture(uLight, uv).rgb;
    c.r += (texture(uLight, uv + off).r - l0.r)*uLightGain;
    c.b += (texture(uLight, uv - off).b - l0.b)*uLightGain;
  }
  c += texture(uBloom, uv).rgb*uBloomAmt;
  if (uDbg > 4.5) c = texture(uDots, uv).rgb*2.0;
  else if (uDbg > 3.5) c = texture(uLight, uv).rgb;
  else if (uDbg > 2.5) c = texture(uMed, uv).rgb;
  else if (uDbg > 1.5) c = vec3(0.5) + vec3(texture(uFluidDbg, uv).xy, 0.0)*0.08;
  else if (uDbg > 0.5) c = texture(uVol, (uv - 0.5)/uOS + 0.5).rgb*4.0;
  c = mdFin(c, vec3(0.0));
  c *= uExposure;
  vec2 q = uv - 0.5;
  c *= 1.0 - uVignette*dot(q, q)*2.0;
  c = toSrgb(neutral(c));
  c += (hash(gl_FragCoord.xy) + hash(gl_FragCoord.xy + 17.17) - 1.0)/255.0;
  fragColor = vec4(c, 1.0);
}
""";
    static final String FS_FINAL = FS_HEAD + COMPOSE + FS_FINAL_2;

    private static final String VS_DOT_0 = """
#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
""";
    private static final String VS_DOT_2 = """

in vec4 aSeed;
in vec4 aRnd;
in float aKind;
uniform sampler2D uScene, uAux, uFluid;
uniform vec2 uRefSize, uRefTan, uSunShear;
uniform vec3 uRefPos, uCamPos;
uniform mat3 uRefRot;
uniform mat4 uRefVP, uView, uProj;
uniform float uDRef, uFovK, uPointSize, uMaxPointSize, uSizeScale, uPass;
uniform float uFluidInfluence, uBrown, uStars, uGrain, uGrainBias, uSunGlint, uSat, uGlint, uSeamGap;
uniform float uSunAmt, uGlowAmt, uBeam, uFanAmt, uIntro, uMedSize, uMedGain, uDay, uNightLift, uAper;
uniform float uHaloLo, uHaloHi, uHaloSize, uHaloGain, uHaloFold, uBodyGlow, uMedClamp, uGlitter;
uniform vec4 uKeep;
uniform vec4 uWat;
uniform vec4 uWatM;

uniform float uDiffSpd;
uniform float uDiffLen;
uniform float uDiffAxial;
uniform float uWaterFlow;
uniform float uSwirl, uSwirlScale, uSwirlSpd;
uniform float uDustLit;
uniform float uFilmLin;

uniform float uGlowDepth;
uniform float uSkyLum;
uniform float uCorDust;

uniform sampler2D uLightL, uLightR;
uniform float uRelight;
uniform float uMEps;
uniform float uMMax;
uniform float uRefOS;
uniform float uFlatNear;
uniform float uInLife;
uniform float uInTravel;
uniform float uDustExtra;
out vec3 vCol;
vec3 vDio;
out float vCaus;
out float vSpark;
out float vSeed;
out float vSz;
out float vOpq;
out float vSoft;
out float vAmb;
out float vHalo;
out float vFull;

uniform float uCausticsScale, uCausticsPower, uCausticsSparkle;
uniform vec3 uCausticsAxisScale, uCausticsSpeed;

float dotNoise(vec3 p){
  const float PHI = 1.618033988;
  const mat3 GOLD = mat3(
    -0.571464913, 0.814921382, 0.096597072,
    -0.278044873, -0.303026659, 0.911518454,
    0.772087367, 0.494042493, 0.399753815
  );
  return dot(cos(GOLD*p), sin(PHI*p*GOLD));
}
float causticsPattern(vec3 worldPos){
  float scale = max(uCausticsScale, 0.0001);
  vec3 p = worldPos*scale*max(uCausticsAxisScale, vec3(0.0001));
  vec3 drift = uTime*uCausticsSpeed;
  float n1 = dotNoise(p + drift);
  float n2 = dotNoise(p*1.73 + vec3(-drift.y, drift.z, -drift.x));
  float n3 = dotNoise(p*3.11 + vec3(drift.z, -drift.x, drift.y));
  float ridges = max(0.0, 1.0 - min(min(abs(n1), abs(n2)), abs(n3))*1.7);
  float crossings = max(0.0, 1.0 - abs(n1 + n2*0.55 - n3*0.35)*1.15);
  return pow(clamp(ridges*0.82 + crossings*0.28, 0.0, 1.0), max(0.001, uCausticsPower));
}


float hashS(vec3 p){ p = fract(p*0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y)*p.z); }
float rnd(float n){ return hash12(vec2(aSeed.x, aRnd.x)*4093.0 + n*17.31); }
float vnoise3(vec3 p){
  vec3 i = floor(p); vec3 f = fract(p); vec3 u = f*f*(3.0 - 2.0*f);
  float a = mix(mix(hash13(i), hash13(i + vec3(1,0,0)), u.x), mix(hash13(i + vec3(0,1,0)), hash13(i + vec3(1,1,0)), u.x), u.y);
  float b = mix(mix(hash13(i + vec3(0,0,1)), hash13(i + vec3(1,0,1)), u.x), mix(hash13(i + vec3(0,1,1)), hash13(i + vec3(1,1,1)), u.x), u.y);
  return mix(a, b, u.z);
}
void cull(){ gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; vCol = vec3(0.0); vDio = vec3(0.0); vCaus = 0.0; vSpark = 0.0; vSeed = 0.0; vSz = 0.0; vOpq = 0.0; vSoft = 0.0; vAmb = 0.0; vHalo = 0.0; vFull = 1.0; }


vec3 walk(float period, float salt){
  float tt = uTime/period + aRnd.x*17.0;
  float i = mod(floor(tt), 4096.0), f = fract(tt);
  vec3 a = vec3(hashS(vec3(aSeed.x*917.0, aRnd.y*613.0, i + salt)), hashS(vec3(aRnd.z*811.0, aSeed.y*733.0, i + salt + 3.1)), hashS(vec3(aRnd.w*659.0, aSeed.w*977.0, i + salt + 7.7)));
  float j = mod(i + 1.0, 4096.0);
  vec3 b = vec3(hashS(vec3(aSeed.x*917.0, aRnd.y*613.0, j + salt)), hashS(vec3(aRnd.z*811.0, aSeed.y*733.0, j + salt + 3.1)), hashS(vec3(aRnd.w*659.0, aSeed.w*977.0, j + salt + 7.7)));
  return mix(a, b, f)*2.0 - 1.0;
}

float gVolL;
vec3 film(vec2 uv, out float t, out float cls){
  ivec2 tc = ivec2(uv*uRefSize);
  vec4 ax = texelFetch(uAux, tc, 0);
  t = exp2((floor(ax.r*255.0 + 0.5) + ax.g)/255.0*11.0) - 1.0;
  cls = floor(ax.b*4.0 + 0.5);
  vec4 sc = uFilmLin > 0.5 ? texture(uScene, uv) : texelFetch(uScene, tc, 0);
  gVolL = sc.a;
  return sc.rgb;
}
bool filmUV(vec3 p, out vec2 uv){
  vec4 c = uRefVP*vec4(p, 1.0);
  uv = c.xy/max(c.w, 1e-3)*0.5 + 0.5;
  return c.w > 0.01 && uv.x > 0.0 && uv.x < 1.0 && uv.y > 0.0 && uv.y < 1.0;
}


bool filmUVc(vec3 p, out vec2 uv){
  vec4 c = uRefVP*vec4(p, 1.0);
  uv = clamp(c.xy/max(c.w, 1e-3)*0.5 + 0.5, 0.5/uRefSize, 1.0 - 0.5/uRefSize);
  return c.w > 0.01;
}





bool offscreen(vec3 p, float rad){
  if (uPass > 1.5 || uFluidInfluence > 1e-4) return false;
  vec4 c = uProj*(uView*vec4(p, 1.0));
  if (c.w < 0.01) return true;
  vec2 m = c.w*1.1 + vec2(uProj[0][0], uProj[1][1])*rad;
  return abs(c.x) > m.x || abs(c.y) > m.y;
}






float waterDist(float s, bool foot){
  if (!foot){
    float L = uWat.w - uWat.z, u = s*(L + uWatM.z);
    if (u < L) return exp(uWat.z + u);
    return 1.0/mix(exp(-uWat.w), exp(-uWat.z), clamp((u - L)/max(uWatM.z, 1e-6), 0.0, 1.0));
  }
  float L = uWat.z - uWat.y, u = s*(uWatM.y + L + uWatM.w);
  if (u < uWatM.y) return exp(mix(uWat.x, uWat.y, sqrt(u/max(uWatM.y, 1e-6))));
  u -= uWatM.y;
  if (u < L) return exp(uWat.y + u);
  return 1.0/mix(exp(-uWat.z), exp(-uWat.y), clamp((u - L)/max(uWatM.w, 1e-6), 0.0, 1.0));
}
float luma(vec3 c){ return dot(c, vec3(0.2126, 0.7152, 0.0722)); }




float flatZ(float z){ return clamp(HD + 0.15*z, HD - 0.6, HD + 0.6); }



const float RIM_Z = 0.5;
float flatW(float dRing){ return uFlatNear*(1.0 - smoothstep(4.0, 12.0, dRing)); }
vec3 flatOnHome(vec3 w, float k){
  if (k <= 0.0) return w;
  vec3 dd = w - uRefPos;
  if (abs(dd.z) < 1e-3) return w;
  return uRefPos + dd*((mix(w.z, flatZ(w.z), k) - uRefPos.z)/dd.z);
}

vec2 liveUV(vec3 w){ vec4 c = uProj*(uView*vec4(w, 1.0)); return c.xy/max(c.w, 1e-3)*0.5 + 0.5; }
vec2 homeUV(vec3 w){ vec4 c = uRefVP*vec4(w, 1.0); return c.xy/max(c.w, 1e-3)*(0.5*uRefOS) + 0.5; }

float relightM(vec3 w){
  if (uRelight <= 0.0) return 1.0;
  float a = luma(texture(uLightL, liveUV(w)).rgb), b = luma(texture(uLightR, homeUV(w)).rgb);
  return pow(clamp((a + uMEps)/(b + uMEps), 1.0/uMMax, uMMax), uRelight);
}

void main(){
  bool medium = uPass > 1.5;
  bool halo = uPass > 0.5 && uPass < 1.5;
  vSoft = 0.0; vOpq = 1.0; vAmb = 1.0; vSeed = 0.0; vHalo = 0.0; vFull = 1.0;
  float du = uDRef/1.5;
  vec3 wp, col;
  float cls = 0.0, keep = 1.0, t = 0.0, kr = aSeed.z;
  bool fixedKeep = false;
  bool seamDot = false;
  bool body = false;
  bool world = false;
  bool isStar = false;
  float centerK = 1.0;
  vec3 star = vec3(0.0);
  float sunCos = 0.0;
  float cyc = -1.0;
  float lifeIn = 0.16;
  float distLook = -1.0;
  float relK = 0.0;
  float rimFill = 0.0;
  vec3 clumpP = vec3(0.0);

  if (aKind < 0.5){

    vec2 uv = aSeed.xy;
    col = film(uv, t, cls);
    vec3 rd = normalize(uRefRot*vec3((uv*2.0 - 1.0)*uRefTan, -1.0));
    bool skyish = cls < 0.5 || (cls > 1.5 && cls < 2.5);
    sunCos = dot(vec3(rd.x, cls > 1.5 ? -rd.y : rd.y, rd.z), uSunDir);
    keep = cls < 0.5 ? uKeep.x : cls < 1.5 ? uKeep.y : cls < 2.5 ? uKeep.z : uKeep.w;

    if (skyish && uStars > 0.01 && !medium){
      float rs = fract(aRnd.y*91.7 + aSeed.w*13.3);
      if (rs > 0.988){
        float b = (rs - 0.988)/0.012;
        float el = cls < 0.5 ? rd.y : -rd.y;
        float tw = 0.62 + 0.38*sin(uTime*(0.7 + 2.4*aRnd.z) + rs*8000.0);
        star = vec3(0.9, 0.94, 1.0)*((0.04 + 0.96*b*b*b)*tw*uStars*smoothstep(0.0, 0.22, el)*(cls < 0.5 ? 1.5 : 0.5));
        keep = 1.0; fixedKeep = true; isStar = true;
      }
    }
    t += (aSeed.w - 0.5)*(cls == 1.0 ? 0.5 : cls == 3.0 ? 1.0 : 0.0);






    if (skyish && !isStar && uGlowDepth > 0.0 && rd.z < -1e-3){
      float lc = luma(col), lv = gVolL;
      float lo = uSkyLum*1.4 + 0.003;
      float gk = max(lv/(lc + 1e-5), smoothstep(lo, lo*2.2 + 0.005, lc));
      vec2 qh = (uRefPos + rd*(-uRefPos.z/rd.z)).xy;

      float z0 = (aSeed.w - 0.36)*5.5;
      z0 = mix(z0, flatZ(z0), flatW(max(length(qh) - (RM + HW), 0.0)));
      float tg = (z0 - uRefPos.z)/rd.z;



      float nearRing = (1.0 - smoothstep(16.0, 30.0, corDr(qh)))*(1.0 - smoothstep(0.015, 0.06, uSkyLum));
      gk = max(gk, nearRing);




      float band = (1.0 - smoothstep(3.0, 7.0, abs(qh.y)))*nearRing;
      if (cls > 1.5 && !(rd.y < -1e-4 && tg > -uRefPos.y/rd.y)) gk = min(gk, band);
      if (fract(aRnd.y*7.31 + aSeed.w*3.17 + 0.5) < gk*uGlowDepth*(1.0 - uDay)){
        distLook = t;


        t = tg;


        relK = smoothstep(1.0, 4.0, corDr(qh));
      }
    }
    wp = uRefPos + rd*t;

    if (relK > 0.0 && !medium){
      float exc = max(luma(col) - uSkyLum*1.2, 0.0);
      col = max(col + vec3(1.0, 0.985, 0.94)*(exc*(relightM(wp) - 1.0)*relK), 0.0);
    }
    centerK = exp(-dot(uv - 0.5, uv - 0.5)*7.0);
    body = cls == 1.0;
    if (body && uBodyGlow > 0.0) col += seamGlow(wp)*uBodyGlow;
    if (cls == 1.0 || cls == 3.0) fixedKeep = true;
    vAmb = skyish ? 1.0 : 0.3;

    if (cls == 1.0 && !medium && wp.y > 0.3){
      float kj = jointIdx(wp.xy);
      if (jointDist(wp.xy, kj) < GAP*0.5 + uSeamGap && seamLevel(kj) < 0.04){
        vec2 uv2; float t2, c2;
        if (filmUV(vec3(wp.xy*0.62, 0.0), uv2)){ col = film(uv2, t2, c2); seamDot = true; }
      }
    }
  } else if (aKind < 2.5){

    bool mir = aKind > 1.5;
    float th = aSeed.x*PI;
    float rr = RM + (aSeed.y*2.0 - 1.0)*(HW + 0.3);
    float zz = aSeed.w < 0.5 ? HD*(1.0 - 0.15*rnd(1.0)) : mix(-HD, HD, rnd(1.0));
    wp = vec3(rr*cos(th), rr*sin(th)*(mir ? -1.0 : 1.0), zz);
    vec2 uv;
    if (!filmUV(wp, uv)){ cull(); return; }
    col = film(uv, t, cls);
    bool hit = mir ? cls == 3.0 : cls == 1.0;
    keep = hit ? 1.0 : 0.1;
    fixedKeep = true;
    body = hit && !mir;
    if (body && uBodyGlow > 0.0) col += seamGlow(wp)*uBodyGlow;
    col *= mix(0.55, 1.0, (zz + HD)/(2.0*HD));
    vAmb = 0.3;
    if (!mir && wp.y > 0.3 && abs(rr - RM) < HW){
      float kj = jointIdx(wp.xy);
      if (jointDist(wp.xy, kj) < GAP*0.5 + uSeamGap){

        float lv = seamLevel(kj);
        float rn = (rr - (RM - HW))/(2.0*HW);
        vec3 em = uSeamCol*(lv*fillGate(lv, rn)*pow(clamp(sin(PI*rn), 0.0, 1.0), 0.8)*1.1);
        vec2 uv2; float t2, c2;
        vec3 through = filmUV(vec3(wp.xy*0.62, 0.0), uv2) ? film(uv2, t2, c2) : col;
        col = em + through*(1.0 - clamp(lv*2.0, 0.0, 1.0));
        seamDot = true; keep = 1.0; body = true; cls = 1.0;
      }
    }
  } else if (aKind < 3.5){

    world = true;
    cls = 5.0;
    bool mir = aSeed.w < 0.26;
    float sel = aRnd.w*(1.0 + uDustExtra);
    vec3 p;



    cyc = fract(uTime*(0.055 + 0.055*aRnd.x)*uDiffSpd + aRnd.x*31.0);
    float go = uDiffSpd > 0.0 ? (1.0 - exp(-2.2*cyc))/(1.0 - exp(-2.2)) : 0.35;
    float travel = uDiffLen*(0.55 + 0.9*rnd(11.0));
    bool corDustK = false;
    if (sel >= 1.0){


      if (uSeamSum < 0.001 || uCorDust < 0.001 || uDay > 0.98){ cull(); return; }
      float tb = aSeed.x*PI;
      float dr = -log(max(rnd(1.0), 1e-4))*4.5 + go*travel*0.9;
      vec2 q = vec2(cos(tb), sin(tb))*(RM + HW + dr - 0.8*rnd(2.0));
      float zz = (rnd(3.0) - 0.5)*2.0*(HD + 2.5);
      p = vec3(q, zz);
      clumpP = vec3(q*0.9, zz) + vec3(17.0, 0.0, 0.0);
      keep = 1.0 - uDay;
      corDustK = true;
    } else if (sel < 0.3){

      float k = min(1.0 + floor(aSeed.x*16.0), 16.0);
      float ph = k*PI/NB;
      vec2 rad = vec2(cos(ph), sin(ph)), nrm = vec2(-rad.y, rad.x);
      bool outw = rnd(3.0) < 0.7;
      if (!outw) lifeIn = uInLife;
      float ex = -log(max(rnd(1.0), 1e-4))*0.5 + go*travel*(outw ? 1.0 : 0.45*uInTravel);

      rimFill = 1.0 - smoothstep(0.6, 2.6, ex);
      float ez = -log(max(rnd(2.0), 1e-4))*(1.0 + 0.18*ex);
      float al = max(RM + (outw ? HW + ex : -(HW + ex)), 0.3);
      float zz = (rnd(4.0) < 0.62 ? 1.0 : -1.0)*(HD*rnd(5.0) + ez);

      if (!outw) zz = mix(zz, HD + RIM_Z*(rnd(12.0) - 0.35), rimFill);
      float ac = (rnd(6.0) + rnd(7.0) + rnd(8.0) - 1.5)*1.4*(0.16 + uBeamSpread*ex);
      p = vec3(rad*al + nrm*ac, zz);
      clumpP = vec3(rad*RM + nrm*(ac*0.3), zz*0.5) + vec3(aSeed.x*40.0, 0.0, 0.0);
    } else if (sel < 0.80){

      float th = aSeed.x*PI;
      float er = -log(max(rnd(1.0), 1e-4))*2.2;
      float ez = -log(max(rnd(2.0), 1e-4))*4.2;
      bool inSide = rnd(3.0) >= 0.6;
      float rr = max(RM + (inSide ? -1.0 : 1.0)*(HW + 0.1 + er), 0.3);
      rimFill = 1.0 - smoothstep(0.6, 2.6, abs(rr - RM) - HW);
      float zr = (rnd(5.0) < 0.62 ? 1.0 : -1.0)*(HD*rnd(6.0) + ez);

      if (inSide) zr = mix(zr, HD + RIM_Z*(rnd(12.0) - 0.35), rimFill);
      p = vec3(rr*cos(th), rr*sin(th), zr);
      clumpP = p;
      vec3 od = vec3(p.xy/max(rr, 1e-3)*(rr - RM), p.z);


      float tr = travel*(inSide ? uInTravel : 1.0);
      if (inSide) lifeIn = uInLife;
      p += normalize(od + vec3(0.0, 0.0, 1e-3))*(go*tr*0.75) + vec3(0.0, 0.0, go*tr*uDiffAxial);
    } else {

      p = vec3((aSeed.x - 0.5)*2.0*max(34.0, uDRef*uRefTan.x*0.8), 0.2 + aSeed.y*aSeed.y*24.0, -22.0 + aSeed.z*(uDRef*0.8 + 22.0));
      clumpP = p;
      p += normalize(p + vec3(0.0, 0.0, 1e-3))*(go*travel*0.6) + vec3(0.0, 0.0, go*travel*uDiffAxial);
      keep = 0.6;
    }

    p.xy += uSunShear*p.z;
    p.y = max(p.y, 0.05);
    if (abs(p.z) < HD && occ2D(p.xy, 0.02, GAP) > 0.5){ cull(); return; }
    wp = mir ? vec3(p.x, -p.y, p.z) : p;

    if (sel < 0.8 || corDustK){
      float fk = flatW(abs(length(p.xy) - RM) - HW);
      if (fk > 0.0){ distLook = length(wp - uCamPos); wp = flatOnHome(wp, fk); }
    }
    if (offscreen(wp, 0.042*uBrown*uFovK*du)){ cull(); return; }
    vec2 uv;
    if (!filmUVc(wp, uv)){ cull(); return; }
    float tb, cb;
    vec3 bg = film(uv, tb, cb);
    if (mir && cb < 1.5){ cull(); return; }

    vec3 V = normalize(p - uCamPos);
    sunCos = dot(V, uSunDir);
    vec3 lit = vec3(0.0);
    if (uSunAmt > 0.001) lit += uSunCol*min(sunVis(p)*phaseHG(sunCos, 0.8)*uSunAmt*uBeam, 1.3);

    if (uSeamSum > 0.001){
      if (corDustK) lit += texture(uLightL, liveUV(wp)).rgb*uCorDust;
      else lit += (seamLight(p)*uDustLit + seamGlow(p)*0.12)*(uGlowAmt*mix(1.0, relightM(wp), smoothstep(1.0, 4.0, length(p.xy) - (RM + HW))));
    }
    if (mir) lit *= 0.45;
    col = mix(lit + bg*0.2, bg*0.9 + lit, uDay);
    kr = rnd(9.0);
    vAmb = 0.6;
    sunCos = 0.0;
  } else {




    cls = 4.0;
    vec3 fh = normalize(vec3(-uRefRot[2].x, 0.0, -uRefRot[2].z)), rt = uRefRot[0];
    float d = waterDist(aSeed.z, aKind > 4.5);
    vec3 rel = uCamPos - uRefPos;
    vec3 fl = -vec3(uView[0].z, uView[1].z, uView[2].z);
    float xc = dot(rel, rt) + (d - dot(rel, fh))*dot(fl, rt)/max(dot(fl, fh), 1e-3);
    float hw = uRefTan.x*d + uWatM.x;
    float xs = (aSeed.x*2.0 - 1.0)*hw;
    wp = vec3(uRefPos.x, 0.0, uRefPos.z) + fh*d + rt*(xs - 2.0*hw*floor((xs - xc)/(2.0*hw) + 0.5));
    wp.y = 0.0;
    clumpP = wp;


    if (uWaterFlow > 0.0){
      cyc = fract(uTime*(0.05 + 0.05*aRnd.x)*max(uDiffSpd, 0.0) + aRnd.x*31.0);
      float gw = (1.0 - exp(-2.2*cyc))/(1.0 - exp(-2.2));
      wp -= fh*(d*uWaterFlow*(gw - 0.5));
    }
    if (offscreen(wp, 0.084*uBrown*uFovK*length(wp - uCamPos))){ cull(); return; }
    vec2 uv;
    if (!filmUVc(wp, uv)){ cull(); return; }
    float cb;
    col = film(uv, t, cb);
    if (cb < 1.5){ cull(); return; }
    if (cb > 2.5) cls = 4.5;
    if (uSeamSum > 0.001) col += seamGlow(vec3(wp.x, 0.4, wp.z))*(0.2*uGlowAmt);

    if (uGlitter > 0.001 && !medium){
      vec3 Vd = normalize(wp - uCamPos);
      vec3 R = vec3(Vd.x, -Vd.y, Vd.z);
      float tw = pow(max(sin(uTime*(1.1 + 2.6*aRnd.y) + aRnd.x*40.0), 0.0), 6.0);
      vec3 gl = vec3(0.0);
      if (uSeamSum > 0.001 && R.z < -1e-3){

        float tq = -wp.z/R.z;
        vec2 q = wp.xy + R.xy*tq;
        float ax = abs(q.x);
        if (tq > 0.0 && ax < RM + HW){
          float yr = sqrt(max(RM*RM - q.x*q.x, 0.0));
          float dv = (q.y - yr)/(0.085*tq + 0.4);
          float lv = seamLevel(clamp(floor(atan(yr, q.x)*(NB/PI) + 0.5), 1.0, NB - 1.0));
          gl += uSeamCol*(lv*exp(-dv*dv)*smoothstep(RM + HW, RM - 0.5, ax)*uGlowAmt);
        }
      }
      if (uSunAmt > 0.001){

        vec3 dS = R - uSunDir;
        gl += uSunCol*(exp(-dS.x*dS.x/(0.05*0.05) - dS.y*dS.y/(0.11*0.11))*uSunAmt*1.6);
      }
      col += min(gl*(tw*uGlitter), vec3(0.9));
    }
    kr = rnd(9.0);
    vAmb = 1.6;

    centerK = exp(-wp.x*wp.x/(26.0*26.0));
  }
  if (keep <= 0.0){ cull(); return; }

  if (!medium && (cls == 3.0 || cls == 4.5)){
    float lr = luma(col);
    col *= mix(1.0, mix(0.35, 1.25, smoothstep(0.02, 0.35, lr)), uGlint);
  }


  float dist = length(wp - uCamPos);
  float ds, w2d;
  if (world){
    ds = clamp((distLook > 0.0 ? distLook : dist)/du, 0.12, 4.0);
    w2d = du*uFovK;
    vDio = wp/du*6.0;
  } else {
    ds = clamp(1.5*pow((distLook > 0.0 ? distLook : dist)/uDRef, 0.3), 0.5, 3.2);
    if (cls < 0.5 || (cls > 1.5 && cls < 2.5)) ds = min(ds, 2.4);
    w2d = dist/ds*uFovK;
    if (aKind > 3.5) vDio = vec3(wp.x, 0.0, wp.z*0.3)/du*5.0;
    else { vec3 q = (wp - uRefPos)*uRefRot; vDio = vec3(q.xy/max(-q.z, 1e-3)/uFovK*ds, -ds); }
  }
  if (medium){





    vec3 dd = wp - uRefPos;
    vec3 mp = dd.z < -1e-3 ? uRefPos + dd*(-uRefPos.z/dd.z) : wp;
    gl_Position = uProj*(uView*vec4(mp, 1.0));
    vCol = min(col, vec3(uMedClamp))*uMedGain;
    vSz = uMedSize;
    gl_PointSize = uMedSize;
    return;
  }


  float vis = 1.0;
  {
    float keepEff = keep;
    if (!fixedKeep){
      if (world){

        vec3 np = clumpP*0.11 + vec3(uTime*0.006, -uTime*0.004, uTime*0.003);
        float vn = vnoise3(np)*0.6 + vnoise3(np*2.7 + 4.3)*0.4;


        keepEff *= mix(mix(0.08, 1.05, smoothstep(0.32, 0.68, vn)), 1.0, rimFill*0.75);
      } else if (aKind > 3.5){

        vec2 np = vec2(clumpP.x*0.045, log(max(length(clumpP - uRefPos), 1.0))*2.2) + vec2(uTime*0.008, -uTime*0.005);
        float vn = vnoise(np)*0.6 + vnoise(np*2.6 + 3.7)*0.4;
        keepEff *= mix(0.15, 1.05, smoothstep(0.3, 0.7, vn));
      } else {
        vec2 vp = vDio.xy*0.85 + vec2(uTime*0.012, -uTime*0.007);
        float vn = vnoise(vp)*0.6 + vnoise(vp*2.3 + 7.1)*0.4;
        keepEff *= mix(0.15, 1.5, smoothstep(0.28, 0.72, vn));
      }
    }
    vis = smoothstep(kr - 0.05, kr + 0.05, keepEff);
    if (vis <= 0.0){ cull(); return; }
  }


  float gr = (aRnd.y + fract(aRnd.y*57.31 + aRnd.w*11.7))*0.5;
  if (seamDot) gr = mix(0.5, gr, 0.25);

  float bias = uGrainBias + uSunGlint*smoothstep(0.90, 0.995, sunCos);
  if (cls == 1.0 || cls == 3.0) bias = uGrainBias*1.35;
  if (seamDot) bias = 0.0;
  float g = exp2((gr - 0.5)*uGrain + bias);
  vec3 tint = mix(vec3(0.93, 0.99, 1.08), vec3(1.05, 1.0, 0.94), clamp(0.5 + (gr - 0.5)*1.8, 0.0, 1.0));
  col = max(mix(vec3(luma(col)), col, uSat), 0.0);

  float nightK = body ? 1.0 : mix((1.0 - smoothstep(0.0, 4.5, ds))*1.35*(world ? 1.0 : uNightLift), 1.0, uDay);
  vCol = col*tint*(g*nightK) + star;
  vOpq = body ? 1.0 : uDay;
  vAmb *= mix(mix(0.12, 1.0, centerK), 1.0, uDay);
  if (halo){

    float hk = smoothstep(uHaloLo, uHaloHi, luma(vCol));
    if (hk < 0.02){ cull(); return; }
    vCol *= hk*uHaloGain;
    vOpq = 0.0;
  } else if (uHaloFold > 0.5){

    float hk = smoothstep(uHaloLo, uHaloHi, luma(vCol));
    if (hk >= 0.02) vHalo = hk*uHaloGain;
  }

  float life = 1.0;
  if (uBrown > 0.001){
    if (cyc >= 0.0){

      life = smoothstep(0.0, lifeIn, cyc)*(1.0 - smoothstep(0.58, 1.0, cyc));
    } else {

      float ph = fract(uTime*(0.07 + 0.09*aRnd.x) + aRnd.x*31.0);
      life = smoothstep(0.0, 0.12, ph)*(1.0 - smoothstep(0.82, 1.0, ph));
    }

    vec3 b = walk(0.38, 0.0)*0.0022 + walk(2.3, 5.0)*0.0085;

    vec3 fq = wp/du*1.3 + vec3(uTime*0.012, uTime*0.008, -uTime*0.01);
    vec3 cv = vec3(sin(fq.y*2.3 + 1.7*sin(fq.z*1.1)), sin(fq.z*1.9 + 1.3*sin(fq.x*1.3)), sin(fq.x*2.1 + 1.5*sin(fq.y*0.9)))*0.013;

    vec3 sw = vec3(0.0);
    if ((world || aKind > 3.5) && uSwirl > 0.0){
      vec3 sq = wp/du*uSwirlScale + vec3(uTime*0.08, uTime*0.05, -uTime*0.04)*uSwirlSpd;
      sw = vec3(sin(sq.y*2.3 + 1.7*sin(sq.z*1.1)), sin(sq.z*1.9 + 1.3*sin(sq.x*1.3)), sin(sq.x*2.1 + 1.5*sin(sq.y*0.9)))*(uSwirl*0.16*(0.45 + aRnd.w));
    }
    vec3 off = (b*(body ? 0.45 : 1.0) + cv*(body ? 0.12 : 1.0) + sw)*(w2d*uBrown);
    if (aKind > 3.5) off.y = 0.0;



    if (rimFill > 0.0){
      vec2 rh = wp.xy/max(length(wp.xy), 1e-3);
      off.xy -= rh*(dot(off.xy, rh)*rimFill);
      off.z *= 1.0 - 0.6*rimFill;
    }
    wp += off;
  }

  vec4 mv = uView*vec4(wp, 1.0);
  vec4 clip = uProj*mv;
  if (uFluidInfluence > 0.0001 && clip.w > 0.0001){

    vec2 suv = clamp(clip.xy/clip.w*0.5 + 0.5, 0.0, 1.0);
    vec2 fv = texture(uFluid, suv).xy;
    float depthAtten = 1.0/(1.0 + ds*0.3);
    mv.xy += fv*(uFluidInfluence*0.02*depthAtten*w2d);
    clip = uProj*mv;
  }
  gl_Position = clip;
  vSeed = fract(aRnd.x*17.13 + aRnd.y*3.71 + aRnd.z*11.47);


  float intro = smoothstep(aRnd.w*0.6, aRnd.w*0.6 + 0.4, uIntro);
  float baseSize = mix(0.6, 1.6, pow(aRnd.z, 4.0));
  float ps = min(uPointSize*baseSize*(120.0/max(ds, 0.1)), uMaxPointSize);
  if (seamDot || isStar) ps *= 0.85;
  ps *= mix(1.0, life, body ? 0.4 : 1.0)*vis*intro;
  if (ps < 0.05){ cull(); return; }

  float coc = uAper*abs(1.0/ds - 1.0/1.5);
  float tot = ps + coc;
  vCol *= pow(ps/tot, 1.4);
  vSoft = smoothstep(0.5, 2.0, coc);
  if (halo){ tot *= uHaloSize; vSoft = 1.0; }
  tot *= uSizeScale;
  if (tot < 0.4*uSizeScale){ cull(); return; }
  vSz = tot;
  vFull = (vHalo > 0.0 ? tot*uHaloSize : tot) + 1.0;
  gl_PointSize = vFull;

  vCaus = 0.0; vSpark = 0.0;
  if (!halo){
    vCaus = causticsPattern(vDio);
    if (uCausticsSparkle > 0.0001){
      float sparse = smoothstep(0.985, 1.0, vSeed);
      float twinkle = 0.5 + 0.5*sin(uTime*mix(4.0, 11.0, vSeed) + vSeed*37.699112);
      float pulse = smoothstep(0.72, 1.0, twinkle);
      pulse *= pulse*pulse;
      vSpark = uCausticsSparkle*sparse*pulse*min(0.1 + 2.0*luma(vCol), 1.0);
    }
  }
}
""";
    static final String VS_DOT = VS_DOT_0 + COMMON + VS_DOT_2;

    private static final String FS_DOT_1 = """

in vec3 vCol;
in float vCaus;
in float vSpark;
in float vSeed;
in float vSz;
in float vOpq;
in float vSoft;
in float vAmb;
in float vHalo;
in float vFull;
uniform float uTime, uPass, uMedW, uHaloSize;
uniform float uCausticsStrength, uCausticsMod;
uniform vec3 uCausticsColor;
out vec4 fragColor;

void main(){
  vec2 uv = gl_PointCoord - 0.5;
  float r2 = dot(uv, uv);
  if (uPass > 1.5){

    float w = max(exp(-r2*20.0) - 0.0067, 0.0)*uMedW;
    fragColor = vec4(vCol*w, w);
    return;
  }
  float d = sqrt(r2)*vFull;
  float disc = clamp(vSz*0.5 - d + 0.5, 0.0, 1.0);

  float glow = 0.0;
  if (vHalo > 0.0){
    float hr = max(vSz*uHaloSize*0.5, 0.25), rh = min(d/hr, 1.0);
    glow = clamp(hr - d + 0.5, 0.0, 1.0)*exp(-rh*rh*2.8)*(0.45 + 0.55*clamp(vSz*uHaloSize, 0.0, 1.0))*vHalo;
  }
  if (disc <= 0.0 && glow < 0.003) discard;
  float rn = min(d/max(vSz*0.5, 0.25), 1.0);
  float a = disc*mix(1.0, exp(-rn*rn*2.8), vSoft);
  a *= 0.45 + 0.55*clamp(vSz, 0.0, 1.0);
  if (uPass > 0.5){ fragColor = vec4(vCol*a, 0.0); return; }

  float c = vCaus;
  vec3 color = vCol*(1.0 + c*uCausticsMod) + uCausticsColor*(c*uCausticsStrength*vAmb);
  if (vSpark > 0.0){
    float r2n = rn*rn*0.25;
    float center = smoothstep(0.18, 0.0, r2n);
    color += mix(uCausticsColor, vec3(1.0), 0.82)*(vSpark*center);
  }
  fragColor = vec4(color*a + vCol*glow, a*vOpq);
}
""";
    static final String FS_DOT = FS_HEAD + FS_DOT_1;

    private static final String FS_LIGHT_2 = """

uniform sampler2D uFluid;
uniform vec2 uOutRes, uTanFov;
uniform vec3 uCamPos;
uniform mat3 uCamRot;
uniform float uSunAmt, uGlowAmt, uFanAmt, uShaft, uFluidK, uDRef, uDrift, uReflK;
uniform vec3 uZoom;
uniform int uSteps;
uniform int uNSteps;
uniform float uFrame;
uniform float uTyn;
out vec4 fragColor;
float flowK(vec3 p){
  float cur = vnoise(vec2(p.x*0.21 + p.y*0.13, p.z*0.085 + uDrift))*0.65 + vnoise(vec2(p.y*0.31 - p.x*0.09 + 4.7, p.z*0.19 + uDrift*1.7))*0.35;
  return 0.35 + 1.5*smoothstep(0.25, 0.8, cur);
}

float fogFlow(vec3 p){ return fogDensity(p)*(0.25 + 0.9*mist(p)); }
void main(){
  vec2 uv = gl_FragCoord.xy/uOutRes;
  vec3 rd = normalize(uCamRot*vec3((uZoom.xy + (uv*2.0 - 1.0 - uZoom.xy)/uZoom.z)*uTanFov, -1.0));
  vec3 ro = uCamPos;
  if (uFluidK > 0.0){ vec2 fv = texture(uFluid, uv).xy*uFluidK; ro += uCamRot[0]*fv.x + uCamRot[1]*fv.y; }

  float tStop = 1e9;
  if (rd.z < -1e-4){
    float tF = (HD - ro.z)/rd.z, tB = (-HD - ro.z)/rd.z;
    vec2 qF = ro.xy + rd.xy*tF, qB = ro.xy + rd.xy*tB;
    qF.y = abs(qF.y); qB.y = abs(qB.y);
    if (tF > 0.0 && occ2D(qF, 0.03, GAP) > 0.5) tStop = tF;
    else if (tB > 0.0 && occ2D(qB, 0.03, GAP) > 0.5) tStop = tB;
  }

  vec3 fan = vec3(0.0);
  if (uSeamSum > 0.001 && uNSteps > 0 && rd.z < -1e-3){



    const float ZB = 8.5, ZM = 8.5;
    bool far2 = uCorK > 0.0;
    float ZF = min(ZM + uCorMax + 2.0, ro.z*0.86);
    float tEnd = min(tStop, 400.0);
    float tN = clamp((ZF - ro.z)/rd.z, 0.0, tEnd), tM = clamp((ZM - ro.z)/rd.z, 0.0, tEnd), tF = clamp((-ZB - ro.z)/rd.z, 0.0, tEnd);
    int nB = far2 ? (uNSteps*2)/5 : 0, nA = uNSteps - nB;
    float dA = (tF - tM)/float(nA), dB = nB > 0 ? (tM - tN)/float(nB) : 0.0;
    vec2 fc = gl_FragCoord.xy + mod(uFrame, 64.0)*vec2(5.588238, 7.388238);
    float jit = fract(52.9829189*fract(dot(fc, vec2(0.06711056, 0.00583715))));
    vec2 cOff = ro.xy - uHome.xy;
    for (int i = 0; i < 64; i++){
      if (i >= uNSteps) break;
      bool zb = i >= nA;
      float dt = zb ? dB : dA;
      if (dt <= 1e-5) continue;
      vec3 p = ro + rd*(zb ? tN + (float(i - nA) + jit)*dB : tM + (float(i) + jit)*dA);
      vec3 p0 = p;
      float side = 1.0;
      if (far2){
        vec2 q = corFoot(p);
        float dr = corDr(q);
        p0 = corOnRay(q, p.z - corZ(dr));


        if (uCorSide > 0.0 && dr > 0.0){
          float kl = uCorK*exp(-uCorK*dr/uCorMax);
          float dz = uHome.z - p.z;
          float g = dot(cOff, q/max(length(q), 1e-3))*uHome.z/(dz*dz);
          side = pow(clamp(abs(1.0 - kl*g), 0.3, 2.5), uCorSide);
        }
      }
      bool refl = p0.y < 0.0;
      vec3 pm = vec3(p0.x, abs(p0.y), p0.z);
      vec3 L = seamLight(pm);
      if (L.r + L.g + L.b < 2e-4) continue;
      fan += L*(mistRay(pm)*side*dt*(refl ? uReflK : 1.0));
    }
    fan *= uTyn;
  }

  vec3 acc = vec3(0.0);
  float sunS = 0.0, sunU = 0.0;
  if (uSunAmt > 0.001 && uSteps > 0){
    float tEnd = min(tStop, 170.0);
    float tA = rd.z < -1e-4 ? clamp(-ro.z/rd.z, 0.0, tEnd) : min(uDRef, tEnd);
    float t0 = max(tA - 34.0, 0.0), t1 = min(tA + 16.0, tEnd);
    float N = float(uSteps);
    float jit = fract(52.9829189*fract(dot(gl_FragCoord.xy + mod(uFrame, 64.0)*vec2(5.588238, 7.388238), vec2(0.06711056, 0.00583715))));
    float phD = phaseHG(dot(rd, uSunDir), 0.72);
    float phR = phaseHG(dot(vec3(rd.x, -rd.y, rd.z), uSunDir), 0.72);
    float T = 1.0;
    for (int i = 0; i < 64; i++){
      if (i >= uSteps) break;
      float u = (float(i) + jit)/N;
      float t, dt;
      if (u < 0.22){ dt = t0/(0.22*N); t = t0*u/0.22; }
      else if (u < 0.82){ dt = (t1 - t0)/(0.6*N); t = t0 + (t1 - t0)*(u - 0.22)/0.6; }
      else { dt = (tEnd - t1)/(0.18*N); t = t1 + (tEnd - t1)*(u - 0.82)/0.18; }
      if (dt <= 0.0) continue;
      vec3 p = ro + rd*t;
      bool refl = p.y < 0.0;
      vec3 pm = vec3(p.x, abs(p.y), p.z);
      float den = fogFlow(pm);
      float v = sunVis(pm);
      float w = T*den*dt*(refl ? uReflK : 1.0);
      sunS += w*v; sunU += w;
      acc += uSunCol*(w*v*(refl ? phR : phD)*uSunAmt*uShaft);
      T *= exp(-den*dt*0.6);
    }
  }

  fragColor = vec4(acc + fan*(uFanAmt*uGlowAmt), sunU > 1e-6 ? sunS/sunU : 1.0);
}
""";
    static final String FS_LIGHT = FS_HEAD + COMMON + FS_LIGHT_2;

    private static final String FS_MEDBLUR_1 = """

uniform sampler2D uTex;
uniform vec2 uOutRes, uDir;
uniform float uResolve;
out vec4 fragColor;
void main(){
  vec2 uv = gl_FragCoord.xy/uOutRes;
  vec4 s = texture(uTex, uv)*0.227027;
  s += (texture(uTex, uv + uDir*1.3846) + texture(uTex, uv - uDir*1.3846))*0.3162162;
  s += (texture(uTex, uv + uDir*3.2308) + texture(uTex, uv - uDir*3.2308))*0.0702703;
  fragColor = uResolve > 0.5 ? vec4(s.rgb/max(s.a, 1e-4), 1.0) : s;
}
""";
    static final String FS_MEDBLUR = FS_HEAD + FS_MEDBLUR_1;

    private static final String FS_TRAIL_1 = """

uniform sampler2D uCur, uPrev, uFluid;
uniform vec2 uOutRes;
uniform float uDamp, uStrength, uThresh;
uniform float uCamSup;
uniform float uHasFluid;
out vec4 fragColor;
void main(){
  vec2 uv = gl_FragCoord.xy/uOutRes;
  vec4 cur = mdFin(texture(uCur, uv), vec4(0.0));
  vec4 prev = mdFin(texture(uPrev, uv), cur);
  float keep = step(uThresh, dot(prev.rgb, vec3(0.299, 0.587, 0.114)));
  vec4 after = max(cur, prev*(uDamp*keep));


  float sup = uCamSup;
  if (uHasFluid > 0.5 && sup > 0.0) sup *= 1.0 - smoothstep(0.15, 0.8, length(texture(uFluid, uv).xy));
  fragColor = mix(cur, after, clamp(uStrength*(1.0 - sup), 0.0, 1.0));
}
""";
    static final String FS_TRAIL = FS_HEAD + FS_TRAIL_1;

    private static final String FS_REFS_1 = """

uniform sampler2D uCur, uPrev, uVol;
uniform vec2 uOutRes;
uniform float uK;
out vec4 fragColor;
void main(){
  vec2 uv = gl_FragCoord.xy/uOutRes;
  vec3 v = texture(uVol, uv).rgb;
  vec4 cur = mdFin(vec4(texture(uCur, uv).rgb + v, dot(v, vec3(0.2126, 0.7152, 0.0722))), vec4(0.0));
  fragColor = mix(mdFin(texture(uPrev, uv), cur), cur, uK);
}
""";
    static final String FS_REFS = FS_HEAD + FS_REFS_1;

    private static final String FS_ACC_1 = """

uniform sampler2D uCur, uPrev;
uniform vec2 uOutRes;
uniform float uK;
out vec4 fragColor;
void main(){
  vec2 uv = gl_FragCoord.xy/uOutRes;
  vec4 c = mdFin(texture(uCur, uv), vec4(0.0));
  fragColor = mix(mdFin(texture(uPrev, uv), c), c, uK);
}
""";
    static final String FS_ACC = FS_HEAD + FS_ACC_1;

    static final String VS_FLUID = """
#version 300 es
precision highp float;
in vec2 aPos;
uniform vec2 texelSize;
out vec2 vUv;
out vec2 vL;
out vec2 vR;
out vec2 vT;
out vec2 vB;
void main(){
  vUv = aPos*0.5 + 0.5;
  vL = vUv - vec2(texelSize.x, 0.0);
  vR = vUv + vec2(texelSize.x, 0.0);
  vT = vUv + vec2(0.0, texelSize.y);
  vB = vUv - vec2(0.0, texelSize.y);
  gl_Position = vec4(aPos, 0.0, 1.0);
}
""";

    private static final String FL_HEAD_1 = """

in vec2 vUv;
in vec2 vL;
in vec2 vR;
in vec2 vT;
in vec2 vB;
out vec4 fragColor;
""";
    static final String FL_HEAD = FS_HEAD + FL_HEAD_1;

    private static final String FS_FL_ADVECT_1 = """

uniform sampler2D uVelocity;
uniform sampler2D uSource;
uniform vec2 texelSize;
uniform float dt;
uniform float dissipation;
void main(){
  vec2 coord = vUv - dt*texture(uVelocity, vUv).xy*texelSize;
  fragColor = mdFin(dissipation*texture(uSource, coord), vec4(0.0));
  fragColor.a = 1.0;
}
""";
    static final String FS_FL_ADVECT = FL_HEAD + FS_FL_ADVECT_1;

    private static final String FS_FL_SPLAT_1 = """

uniform sampler2D uTarget;
uniform float aspectRatio;
uniform vec3 color;
uniform vec2 point;
uniform vec2 prevPoint;
uniform float radius;
float segmentDistance(vec2 uv, vec2 a, vec2 b){
  vec2 pa = uv - a;
  vec2 ba = b - a;
  pa.x *= aspectRatio;
  ba.x *= aspectRatio;
  float h = clamp(dot(pa, ba)/max(dot(ba, ba), 1e-6), 0.0, 1.0);
  return length(pa - ba*h);
}
void main(){
  float d = segmentDistance(vUv, prevPoint, point);
  vec3 splat = exp(-(d*d)/max(radius, 1e-6))*color;
  vec3 base = texture(uTarget, vUv).xyz;
  fragColor = vec4(mdFin(base + splat, vec3(0.0)), 1.0);
}
""";
    static final String FS_FL_SPLAT = FL_HEAD + FS_FL_SPLAT_1;

    private static final String FS_FL_CURL_1 = """

uniform sampler2D uVelocity;
void main(){
  float L = texture(uVelocity, vL).y;
  float R = texture(uVelocity, vR).y;
  float T = texture(uVelocity, vT).x;
  float B = texture(uVelocity, vB).x;
  float vorticity = R - L - T + B;
  fragColor = vec4(0.5*vorticity, 0.0, 0.0, 1.0);
}
""";
    static final String FS_FL_CURL = FL_HEAD + FS_FL_CURL_1;

    private static final String FS_FL_VORT_1 = """

uniform sampler2D uVelocity;
uniform sampler2D uCurl;
uniform float curl;
uniform float dt;
void main(){
  float L = texture(uCurl, vL).x;
  float R = texture(uCurl, vR).x;
  float T = texture(uCurl, vT).x;
  float B = texture(uCurl, vB).x;
  float C = texture(uCurl, vUv).x;
  vec2 force = 0.5*vec2(abs(T) - abs(B), abs(R) - abs(L));
  force /= length(force) + 0.0001;
  force *= curl*C;
  force.y *= -1.0;
  vec2 vel = texture(uVelocity, vUv).xy;
  fragColor = mdFin(vec4(vel + force*dt, 0.0, 1.0), vec4(0.0, 0.0, 0.0, 1.0));
}
""";
    static final String FS_FL_VORT = FL_HEAD + FS_FL_VORT_1;

    private static final String FS_FL_DIV_1 = """

uniform sampler2D uVelocity;
void main(){
  float L = texture(uVelocity, vL).x;
  float R = texture(uVelocity, vR).x;
  float T = texture(uVelocity, vT).y;
  float B = texture(uVelocity, vB).y;
  vec2 C = texture(uVelocity, vUv).xy;
  if (vL.x < 0.0){ L = -C.x; }
  if (vR.x > 1.0){ R = -C.x; }
  if (vT.y > 1.0){ T = -C.y; }
  if (vB.y < 0.0){ B = -C.y; }
  float div = 0.5*(R - L + T - B);
  fragColor = vec4(div, 0.0, 0.0, 1.0);
}
""";
    static final String FS_FL_DIV = FL_HEAD + FS_FL_DIV_1;

    private static final String FS_FL_CLEAR_1 = """

uniform sampler2D uTexture;
uniform float value;
void main(){
  fragColor = mdFin(value*texture(uTexture, vUv), vec4(0.0));
}
""";
    static final String FS_FL_CLEAR = FL_HEAD + FS_FL_CLEAR_1;

    private static final String FS_FL_PRES_1 = """

uniform sampler2D uPressure;
uniform sampler2D uDivergence;
void main(){
  float L = texture(uPressure, vL).x;
  float R = texture(uPressure, vR).x;
  float T = texture(uPressure, vT).x;
  float B = texture(uPressure, vB).x;
  float divergence = texture(uDivergence, vUv).x;
  float pressure = (L + R + B + T - divergence)*0.25;
  fragColor = mdFin(vec4(pressure, 0.0, 0.0, 1.0), vec4(0.0, 0.0, 0.0, 1.0));
}
""";
    static final String FS_FL_PRES = FL_HEAD + FS_FL_PRES_1;

    private static final String FS_FL_GRAD_1 = """

uniform sampler2D uPressure;
uniform sampler2D uVelocity;
void main(){
  float L = texture(uPressure, vL).x;
  float R = texture(uPressure, vR).x;
  float T = texture(uPressure, vT).x;
  float B = texture(uPressure, vB).x;
  vec2 velocity = texture(uVelocity, vUv).xy;
  velocity.xy -= vec2(R - L, T - B);
  fragColor = mdFin(vec4(velocity, 0.0, 1.0), vec4(0.0, 0.0, 0.0, 1.0));
}
""";
    static final String FS_FL_GRAD = FL_HEAD + FS_FL_GRAD_1;

  }
  // ---------------------------------------------------------------- END GENERATED SHADERS
}
