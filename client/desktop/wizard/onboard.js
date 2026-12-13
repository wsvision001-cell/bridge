'use strict';
/* 本机服务端引导（11-27 维护者拍板的 setup-settings-demo 移植）：你好 → 分页 → 出门在外 → 手机。
   标志性的件只有一个：月桥。「你好」页上它是一幅大线稿；进了向导，同一组路径形变成顶上的进度桥，一步砌一块拱石：
   「你好」占两块（选了这台电脑一块、服务端起来一块），之后每走完一步砌一块；手机扫码连上时倒影画完合成满月；
   「进入 bridge」时线稿换成应用图标再进主页。
   同一页三种形态（?mode=）：setup = 第一次打开 / 托盘「换服务器…」；edit = 托盘「重新配置…」；access = 托盘「访问信息…」小窗。
   能力全是真的：服务端经主进程的 IPC 起停与写配置（server:*），起来以后分页的安装与登录经 server:api 代调本机服务端的
   白名单接口（令牌留在主进程，页面拿不到）。拿不到的信号不假装：比如手机连上，只认 /api/pair/connect/wait 回的 redeemed。
   依赖：page-i18n.js（L）、ink.js、wizard/motion.js、wizard/marks.js。 */

/* ══ 环境 ══════════════════════════════════════════════════════════ */
const MODE = ['edit', 'access'].includes(QS.get('mode')) ? QS.get('mode') : 'setup';
const D = window.BridgeDesktop || makeMock();
const setup = D.serverSetup || {};
const errText = (e) => String((e && e.message) || e || '').replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
const api = async (op, body) => {
  if (typeof setup.api !== 'function') throw new Error(L.T('这个版本的客户端还不能在这里设置分页'));
  const r = await setup.api({ op, body: body || {} });
  if (r && r.error && r.ok !== true) throw new Error(L.tr(String(r.error)));
  return r || {};
};
const openUrl = (u) => { try { D.app?.openExternal?.(u); } catch {} };
const copyText = async (text, btn, back) => {
  try { await navigator.clipboard.writeText(String(text || '')); } catch { return; }
  if (!btn) return;
  const lb = btn.querySelector(':scope > .lb') || btn;
  const prev = back || lb.textContent;
  setText(lb, L.T('已复制'));
  clearTimeout(btn._ct); btn._ct = setTimeout(() => setText(lb, prev), T(1400));
};

// 明暗跟随系统（?theme= 可强制，预览用）；品牌标与窗控按钮配色一起换
const darkMq = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const f = QS.get('theme');
  root.dataset.theme = (f === 'dark' || f === 'light') ? f : (darkMq.matches ? 'dark' : 'light');
  refreshMarks();
  try { window.Ink?.syncChrome?.(); } catch {}
}
darkMq.addEventListener?.('change', applyTheme);
applyTheme();

/* ══ 状态 ══════════════════════════════════════════════════════════ */
const OB = {
  step: 0, done: [false, false, false, false, false], booted: false, runtime: 'idle', awaiting: false, initFailed: false, bootErr: '',
  conn: null, server: null, comp: true,
  port: 8787, portSt: '', portNote: '', portErr: '', portEdited: false, lan: true,
  autostart: true, autoSupported: false, autoTouched: false, keep: true, keepSupported: false, keepTouched: false,
  sel: { claude: false, codex: false, agy: false, dimensio: false, studio: false },   // 一开始一个都不选（维护者 11-27）
  st: { claude: 'wait', codex: 'wait', agy: 'wait', dimensio: 'wait', studio: 'wait' },
  info: {}, err: {}, warn: {}, prog: {}, flow: {}, mods: null, active: null,
  claudeHow: 'token', studioHow: 'key', dmPick: 'deepseek', restarting: false,
  pa: null, pub: null, paBusy: false, paErr: '', otherOpen: false,
  paired: false, access: null, tokShown: false,
};
const MOD_ID = { codex: 'codex', agy: 'agy', dimensio: 'dimensio', studio: 'studio' };
const S_PAGES = 1, S_PUB = 2, S_PHONE = 3;
const stepNames = () => [L.T('你好'), L.T('分页'), L.T('出门在外'), L.T('手机')];
const pinfo = (p) => ({ claude: L.T('Anthropic 的编程 agent'), codex: L.T('OpenAI 的编程 agent'), agy: L.T('Google 的 agent 平台'), dimensio: L.T('接各家模型的 agent'), studio: L.T('生图、视频、配音、音乐') }[p]);
// dimensio 能接的几家（OpenAI 兼容地址；模型中心识别后按它自己的适配走）
const DM = [
  { id: 'deepseek', name: () => 'DeepSeek', url: 'https://api.deepseek.com/v1' },
  { id: 'kimi', name: () => 'Kimi', url: 'https://api.moonshot.cn/v1' },
  { id: 'zhipu', name: () => L.T('智谱'), url: 'https://open.bigmodel.cn/api/paas/v4' },
  { id: 'qwen', name: () => L.T('通义千问'), url: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
  { id: 'openrouter', name: () => 'OpenRouter', url: 'https://openrouter.ai/api/v1' },
];
const dmOf = (id) => DM.find((x) => x.id === id) || DM[0];

/* ══ 月桥几何（窗口像素，1:1 画）══ */
const GEO = { hero: { cx: 500, wy: 232, R: 56, half: 112, aw: 2.6, ww: 1.3, rw: 2.2, gap: 0 }, prog: { cx: 500, wy: 90, R: 34, half: 270, aw: 2.4, ww: 1.1, rw: 2, gap: 10 } };
const waterD = (g) => `M${g.cx - g.half} ${g.wy}L${g.cx + g.half} ${g.wy}`;
const ghostD = (g) => arcD(g.cx, g.wy, g.R, 180, 360);
let W = null, curGeo = 'hero';
function measureGeo() {
  const w = innerWidth;
  Object.assign(GEO.prog, { cx: w / 2, half: Math.max(140, Math.min(270, w / 2 - 70)) });
  GEO.hero.cx = w / 2;
  const slot = W && !W.hello.hidden && W.hello.querySelector('.slot');
  if (slot) GEO.hero.wy = slot.getBoundingClientRect().top + GEO.hero.R;
}
function sizeSvg() { const s = W.svg; s.setAttribute('width', innerWidth); s.setAttribute('height', innerHeight); s.setAttribute('viewBox', `0 0 ${innerWidth} ${innerHeight}`); }

function mount() {
  document.body.insertAdjacentHTML('afterbegin', `
  <div class="ob at-hello${MODE !== 'setup' ? ' compact' : ''}">
    <svg class="mbl" aria-hidden="true" style="color:var(--tx)">
      <defs><linearGradient id="rfg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="currentColor" stop-opacity=".6"/><stop offset="1" stop-color="currentColor" stop-opacity=".14"/></linearGradient></defs>
      <path class="m-water"/><path class="m-ghost"/>
      ${'<path class="m-seg" pathLength="1"/>'.repeat(5)}
      ${'<path class="m-rf" pathLength="1" stroke="url(#rfg)"/>'.repeat(2)}
    </svg>
    <i class="m-tip"></i>
    <img class="m-app" src="wizard/app-icon.svg" alt="">
    <div class="tbar"><img class="ai" src="wizard/app-icon.svg" alt=""><span class="tt">The Bridge</span><span class="tchip" aria-live="polite"></span></div>
    <div class="ob-head"><div class="mb"><div class="steps"></div></div></div>
    <div class="ob-body"><div class="ob-scroll" hidden><div class="ob-col rg"></div></div></div>
    <div class="hello-host rg"></div>
    <div class="ob-foot"><button class="btn ghost lg" data-ob="back"><span class="lb"></span></button><span class="sum"></span><span class="sp"></span><button class="btn ghost lg" data-ob="alt" hidden><span class="lb"></span></button><button class="btn pri lg" data-ob="next"><span class="lb"></span></button></div>
    <div class="lang-host"></div>
  </div>`);
  const q = (s) => document.querySelector(s);
  W = { ob: q('.ob'), svg: q('.mbl'), water: q('.m-water'), ghost: q('.m-ghost'), segs: $$('.m-seg'), refl: $$('.m-rf'), tip: q('.m-tip'), app: q('.m-app'),
    tbar: q('.tbar'), chip: q('.tchip'), stepsBox: q('.steps'), stage: q('.ob-col'), scroll: q('.ob-scroll'), hello: q('.hello-host'), foot: q('.ob-foot'),
    next: q('[data-ob="next"]'), back: q('[data-ob="back"]'), alt: q('[data-ob="alt"]'), sum: q('.sum'), lang: q('.lang-host'), busy: false, steps: [] };
  renderSteps();
  sizeSvg();
  measureGeo();
  W.segs.forEach((p) => { p.style.strokeDasharray = '1 2'; p.style.strokeDashoffset = HIDE; });
  W.refl.forEach((p) => { p.style.strokeDasharray = '1 2'; p.style.strokeDashoffset = HIDE; });
  W.ghost.style.opacity = 0;
  W.ob.addEventListener('click', obClick);
  W.ob.addEventListener('input', obInput);
  W.ob.addEventListener('change', obChange);
  W.ob.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('input.fld')) { const b = e.target.closest('.signin, .join, .res, .frow, .form-sec')?.querySelector('[data-enter]'); if (b) { e.preventDefault(); b.click(); } } });
  addEventListener('resize', () => { sizeSvg(); measureGeo(); setGeo(curGeo, true); });
  W.hello.addEventListener('scroll', () => { if (W.ob.classList.contains('at-hello') && !W.busy) { measureGeo(); setGeo('hero', true); } }, { passive: true });
  L.mountToggle(W.lang);
  if (MODE === 'access') W.tbar.hidden = true;
}
function renderSteps() {
  W.stepsBox.innerHTML = stepNames().map((n, i) => `<button data-stepi="${i}">${esc(n)}</button>`).join('');
  W.steps = $$('button', W.stepsBox);
  if (W.stepsGone) W.steps.forEach((b) => { b.style.opacity = 0; b.style.pointerEvents = 'none'; });
  syncSteps();
}

// 把桥摆成某一套几何。不瞬移时，同一组路径的 d 和线宽一起形变过去（不换图）
function setGeo(name, instant, o = {}) {
  const g = GEO[name], from = { ...(o.from || GEO[curGeo]) };
  curGeo = name;
  const segD = archSegs(g.cx, g.wy, g.R, g.gap), segF = archSegs(from.cx, from.wy, from.R, from.gap);
  const rf = reflHalves(g.cx, g.wy, g.R), rfF = reflHalves(from.cx, from.wy, from.R);
  const dur = o.dur ?? SP.open.dur, ease = o.ease ?? SP.open.easing;
  const mv = (el, dTo, dFrom, swTo, swFrom) => {
    el.getAnimations().forEach((a) => a.id === 'geo' && a.cancel());
    el.setAttribute('d', dTo); el.style.strokeWidth = swTo + 'px';
    if (!instant && !RM) anim(el, [{ d: `path("${dFrom}")`, strokeWidth: swFrom + 'px' }, { d: `path("${dTo}")`, strokeWidth: swTo + 'px' }], { dur, ease, delay: o.delay, id: 'geo' });
  };
  mv(W.water, waterD(g), waterD(from), g.ww, from.ww);
  mv(W.ghost, ghostD(g), ghostD(from), 1.5, 1.5);
  W.segs.forEach((p, i) => mv(p, segD[i], segF[i], g.aw, from.aw));
  W.refl.forEach((p, i) => mv(p, rf[i], rfF[i], g.rw, from.rw));
}
// 应用图标里的月桥：72 宽的可见窗里，圆心在 36、水面在 37、半径 19（scripts/brand/mark.cjs）——让图标里的那轮月亮正好压在线稿上
function placeApp(g) { const S = 72 / 19 * g.R; W.app.style.cssText = `left:${g.cx - S / 2}px;top:${g.wy - 37 / 72 * S}px;width:${S}px;height:${S}px;display:block`; }
// 笔尖沿一条路径走（和路径的画法同一条缓动，所以笔尖始终压在线头上）
function penKF(N = 32) {
  const kf = [];
  for (let k = 0; k <= N; k++) { const u = k / N; kf.push({ offset: u, offsetDistance: (easeIO(u) * 100).toFixed(2) + '%', opacity: u < .05 ? u / .05 : u > .95 ? (1 - u) / .05 : 1 }); }
  return kf;
}
function pen(d, dur, delay = 0) { if (RM) return; W.tip.style.offsetPath = `path("${d}")`; anim(W.tip, penKF(), { dur, delay, ease: 'linear', fill: 'backwards' }); }
// 砌一块拱石：笔尖沿这一段走，到头时石头落一下（线宽鼓起再回去）
function laySeg(i, o = {}) {
  if (OB.done[i] && !o.force) return Promise.resolve();
  OB.done[i] = true;
  const p = W.segs[i], g = GEO[curGeo], Dd = o.dur ?? 480, d0 = o.delay ?? 0;
  p.style.strokeDasharray = '1 2'; p.style.strokeDashoffset = 0;
  const a = anim(p, penKeyframes(0, 1), { dur: Dd, delay: d0, ease: 'linear' });
  pen(p.getAttribute('d'), Dd, d0);
  anim(p, [{ strokeWidth: g.aw + 'px' }, { strokeWidth: g.aw * 1.9 + 'px', offset: .3 }, { strokeWidth: g.aw + 'px' }], { dur: SP.pop.dur, delay: d0 + Dd - 40, ease: 'cubic-bezier(.3,1.3,.5,1)' });
  syncSteps();
  return a.finished;
}
function syncSteps() {
  W.steps.forEach((b, i) => { b.classList.toggle('done', i > 0 && OB.done[i + 1] && i !== OB.step); b.classList.toggle('past', i === 0 && OB.step > 0); b.classList.toggle('cur', i === OB.step && OB.step > 0); });
}
// 标题栏里的服务端状态：先是「正在启动…」，起来了换成端口，绿点弹出来
function setBootChip(state) {
  const c = W.chip;
  if (!c.querySelector('.ct')) { c.innerHTML = '<i class="dot"></i><span class="ct"></span>'; anim(c, [{ opacity: 0, transform: 'translateY(-3px)' }, { opacity: 1, transform: 'none' }], { dur: 300 }); }
  const ct = c.querySelector('.ct');
  c.classList.toggle('bad', state === 'error');
  if (state === 'starting') { c.classList.remove('on'); setText(ct, OB.restarting ? L.T('正在重启本机服务端…') : L.T('正在启动本机服务端…')); return; }
  if (state === 'error') { c.classList.remove('on'); setText(ct, L.T('本机服务端没有起来')); return; }
  setText(ct, L.T('本机服务端 · {port}', { port: OB.port }));
  if (!c.classList.contains('on')) { c.classList.add('on'); anim(c.querySelector('.dot'), [{ transform: 'scale(0)' }, { transform: 'scale(1)' }], { dur: SP.pop.dur, ease: SP.pop.easing }); }
}

/* ══ 你好 ══════════════════════════════════════════════════════════ */
const isInit = () => Boolean(OB.server && OB.server.initialized) || Boolean(OB.conn && OB.conn.kind === 'managed' && OB.conn.initialized);
function helloHTML() {
  // 连本机工程（attach）的永远不进向导：只给「连接已有的服务器」和返回
  const attach = Boolean(OB.conn && OB.conn.kind === 'attach');
  // macOS 版只是瘦客户端（platform/layout.cjs thinClientOnly）：不提本机服务端，也不引导去装安装包
  const thin = Boolean(OB.conn && OB.conn.thinClientOnly);
  const local = attach || thin ? '' : !OB.comp
    ? `<div class="choice off"><span class="ic">${ico('localpc')}</span><b>${L.T('用这台电脑当服务器')}</b><span>${L.T('这台电脑没装服务端组件。重新运行安装包，安装类型选「桌面客户端 + 本机服务端」，已有的设置都会保留。')}</span><span class="cact"><button class="btn sm" data-ob="getInstaller">${ico('external', 's14')}<span class="lb">${L.T('下载安装包')}</span></button></span></div>`
    : isInit() && OB.booted === false
      ? `<button class="choice" data-ob="local"><span class="ic">${ico('localpc')}</span><b>${L.T('继续用这台电脑')}</b><span>${L.T('本机服务端已经设置好了，回到 bridge。')}</span></button>`
      : `<button class="choice" data-ob="local"><span class="ic">${ico('localpc')}</span><b>${L.T('用这台电脑当服务器')}</b><span>${L.T('agent 跑在这台电脑上。第一次用 bridge，选这个。')}</span></button>`;
  const adv = !attach && OB.comp && !(isInit() && !OB.booted) ? `<div class="hadv-w"><button class="hadv" data-ob="advPop" aria-haspopup="dialog"><span>${L.T('高级')}</span><span data-advsum>${esc(advSum())}</span>${CHEV}</button></div>` : '<div class="hadv-w"></div>';
  const back = OB.conn && OB.conn.configured && !OB.booted ? `<div class="hback"><button class="lnk" data-ob="connBack">${L.T('不换了，返回')}</button></div>` : '';
  return `<div class="hello">
      <div class="slot"></div>
      <h1>${L.T('电脑上的 agent，随身带着')}</h1>
      <p class="lead">${L.T('Claude Code、Codex、Antigravity 跑在你自己的电脑上；<br>手机、平板和别的电脑连过来，看着它们干活，接着往下说。')}</p>
      <div class="choices">
        ${local}
        <button class="choice" data-ob="remote"><span class="ic">${ico('connect')}</span><b>${L.T('连接已有的服务器')}</b><span>${L.T('服务器在 VPS 或另一台电脑上，有地址就行。')}</span></button>
        ${adv}${back}
      </div>
      <div class="ferr" data-helloerr hidden></div>
    </div>`;
}
function renderHello(first) {
  OB.step = 0;
  closeAdvPop(true);
  W.ob.classList.add('at-hello');
  W.hello.hidden = false; W.scroll.hidden = true; W.lang.hidden = false;
  W.hello.innerHTML = helloHTML();
  syncSteps();
  measureGeo();
  if (first) { setGeo('hero', true); introHello(); }
}
// 开场：水线从中间向两边铺开；拱从左脚一笔画到右脚（五块石头首尾相接，读成一笔），笔尖跟着走；标题顺着笔的方向显出来
function introHello() {
  return scene(/* 开场：月桥一笔画出来 */ async () => {
    const g = GEO.hero, Dd = 880, t0 = 200;
    W.segs.forEach((p) => { p.style.strokeDashoffset = 0; });
    anim(W.water, [{ d: `path("M${g.cx} ${g.wy}L${g.cx} ${g.wy}")`, strokeOpacity: 0 }, { d: `path("${waterD(g)}")`, strokeOpacity: .32 }], { dur: 700, ease: EASE.decel });
    W.segs.forEach((p, i) => anim(p, penKeyframes(i, 5), { dur: Dd, delay: t0, ease: 'linear' }));
    pen(ghostD(g), Dd, t0);
    const h1 = $('.hello h1', W.hello), lead = $('.hello .lead', W.hello), cards = $$('.choice', W.hello);
    anim(h1, [{ clipPath: 'inset(-20% 100% -20% 0)', transform: 'translateX(-8px)' }, { clipPath: 'inset(-20% 0 -20% 0)', transform: 'none' }], { dur: 760, delay: 560, ease: EASE.decel });
    anim(lead, [{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }], { dur: 460, delay: 860, ease: EASE.decel });
    cards.forEach((c, i) => anim(c, [{ opacity: 0, transform: 'translateY(12px) scale(.985)' }, { opacity: 1, transform: 'none' }], { dur: SP.move.dur, delay: 980 + i * 80, ease: SP.move.easing }));
    $$('.hadv, .hback', W.hello).forEach((x) => anim(x, [{ opacity: 0 }, { opacity: 1 }], { dur: 400, delay: 1200, ease: EASE.fade }));
    anim(W.lang, [{ opacity: 0 }, { opacity: 1 }], { dur: 400, delay: 1200, ease: EASE.fade });
  });
}
function helloErr(msg) { const e = $('[data-helloerr]', W.hello); if (!e) return; e.textContent = msg; if (e.hidden) openH(e); }

// 「用这台电脑当服务器」：大桥收成顶上的进度桥；第一块石头留着，其余从右往左擦成虚线（路还没走完）；
// 同时按「高级」里的值把服务端拉起来，起来了第二块石头砌上
async function goLocal(card) {
  if (W.busy) return;
  // 已经设置好的本机服务端（托盘「换服务器…」进来）：直接回去，不重新初始化
  if (isInit() && !OB.booted) {
    W.busy = true; busyOn(card);
    try { const r = await D.connection.set({ kind: 'managed' }); if (!r || !r.ok) throw new Error((r && r.error) || L.T('连接失败')); }
    catch (e) { unbusy(card); helloErr(L.tr(errText(e))); }
    W.busy = false;
    return;
  }
  closeAdvPop(true);
  W.busy = true;
  if (!OB.booted) {
    // 端口先核一遍：框里现在这个端口的结论（被占且没手改过就自动换成建议的那个）
    await probePort(true);
    if (OB.portSt === 'bridge' || OB.portSt === 'other' || OB.portSt === 'invalid') {
      W.busy = false;
      openAdvPop($('[data-ob="advPop"]', W.hello));
      return;
    }
    if (OB.conn && OB.conn.kind !== 'managed') {
      try {
        const r = await D.connection.set({ kind: 'managed' });
        if (!r || !r.ok) throw new Error((r && r.error) || L.T('连接失败'));
        OB.conn.kind = 'managed';
      } catch (e) { W.busy = false; helloErr(L.tr(errText(e))); return; }
    }
  }
  await scene(/* 大桥收成进度桥，服务端启动 */ async () => {
    const hello = W.hello;
    anim(hello, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-8px)' }], { dur: 180, ease: EASE.accel, fill: 'forwards' });
    anim(W.lang, [{ opacity: 1 }, { opacity: 0 }], { dur: 160, ease: EASE.accel, fill: 'forwards' });
    W.ob.classList.remove('at-hello');
    setGeo('prog', false, { from: GEO.hero });
    W.ghost.style.opacity = 1;
    anim(W.ghost, [{ opacity: 0 }, { opacity: 1 }], { dur: 320, delay: 240, ease: EASE.fade });
    const keep = OB.booted ? 2 : 1;
    for (let i = 4; i >= keep; i--) { if (OB.done[i]) continue; const p = W.segs[i]; p.style.strokeDashoffset = HIDE; anim(p, [{ strokeDashoffset: 0 }, { strokeDashoffset: HIDE }], { dur: 300, delay: 40 + (4 - i) * 60, ease: EASE.std }); }
    OB.done[0] = true; if (!OB.booted) OB.done.fill(false, 1);
    W.segs.forEach((p, i) => { if (OB.done[i]) p.style.strokeDashoffset = 0; });
    W.steps.forEach((b, i) => anim(b, [{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'none' }], { dur: 320, delay: 300 + i * 40, ease: EASE.decel }));
    anim(W.foot, [{ opacity: 0, transform: 'translateY(12px)' }, { opacity: 1, transform: 'none' }], { dur: SP.move.dur, delay: 240, ease: SP.move.easing });
    await sleep(170);
    hello.hidden = true; hello.getAnimations().forEach((a) => a.cancel());
    W.lang.hidden = true; W.lang.getAnimations().forEach((a) => a.cancel());
    showStep(S_PAGES, 1);
  });
  W.busy = false;
  if (!OB.booted && OB.runtime !== 'starting') startServer();
}
// 按「高级」里的值初始化并启动（留空的都保留既有值：工作空间沿用默认，Claude 在「分页」里单独接）
async function startServer() {
  OB.started = true; OB.runtime = 'starting'; OB.awaiting = true; OB.bootErr = ''; OB.initFailed = false;
  setBootChip('starting'); renderBootNote(); footFor(OB.step);
  try {
    const r = await setup.init({ port: Number(OB.port), allowLan: OB.lan, claude: { kind: 'token', value: '' } });
    if (r && r.cancelled) { OB.runtime = OB.booted ? 'ready' : 'idle'; OB.awaiting = false; setBootChip(OB.booted ? '' : 'error'); return; }
    if (r && r.port) OB.port = r.port;
    // 开机启动：第一次设置时主进程会按规矩默认打开；人在「高级」里明确改过才照人的来
    if (OB.autoSupported && OB.autoTouched) D.autostart?.set?.(OB.autostart).catch?.(() => {});
    if (OB.keepSupported && OB.keepTouched) D.serverProcess?.setPrefs?.({ keepOnline: OB.keep }).catch?.(() => {});
  } catch (e) {
    OB.runtime = 'error'; OB.awaiting = false; OB.initFailed = true; OB.bootErr = L.tr(errText(e));
    setBootChip('error'); renderBootNote(); footFor(OB.step);
  }
}
function onRuntime(s) {
  if (!s) return;
  if (s.state === 'starting') { OB.awaiting = false; OB.runtime = 'starting'; if (OB.started || OB.booted) setBootChip('starting'); }
  else if (s.state === 'ready') {
    if (OB.awaiting) return;          // 刚点完启动：旧实例的 ready 不算，等这次启动的结果
    OB.runtime = 'ready'; OB.bootErr = '';
    if (MODE !== 'setup') { onEditReady(); return; }
    if (!OB.started && !OB.booted) return;   // 托盘「换服务器…」进来时服务早就在跑：那不是这一趟启动的
    const first = !OB.booted;
    OB.booted = true; OB.restarting = false;
    setBootChip();
    if (first) scene(/* 服务端起来：砌第二块 */ () => laySeg(1, { dur: 420 }));
    serverUp();
  } else if (s.state === 'error') {
    if (OB.awaiting) OB.awaiting = false;
    OB.runtime = 'error'; OB.restarting = false; OB.bootErr = s.message || L.T('本机服务端没有起来');
    if (MODE !== 'setup') { onEditReady(); return; }
    if (OB.started || OB.booted) setBootChip('error');
  } else return;
  renderBootNote(); footFor(OB.step);
}
// 服务端（重新）起来了：读一遍各分页的现状、公网访问的现状
async function serverUp() {
  loadPages();
  if (OB.step === S_PUB) loadPublic();
  if (OB.step === S_PHONE) pairStart();
}
// 步骤正文顶上的状态说明（平铺浅底）：启动失败时给出原因和三个去处
function renderBootNote() {
  const box = $('[data-bootnote]', W.stage); if (!box) return;
  if (OB.runtime !== 'error') { if (!box.hidden) closeH(box); return; }
  box.innerHTML = `<div class="note bad"><b>${L.T('本机服务端没有起来')}</b><div class="msg">${esc(OB.bootErr)}</div><div class="acts">
    ${OB.initFailed ? '' : `<button class="btn sm" data-ob="bootRetry"><span class="lb">${L.T('重试启动')}</span></button><button class="btn sm ghost" data-ob="bootLog">${L.T('打开日志位置')}</button>`}
    ${MODE === 'setup' ? `<button class="btn sm ghost" data-ob="bootBack">${L.T('回到上一步改端口')}</button>` : ''}</div></div>`;
  if (box.hidden) openH(box);
}

// 「连接已有的服务器」：两张卡原地收成一张表单
function goRemote() {
  closeAdvPop(true);
  const box = $('.choices', W.hello);
  const j = document.createElement('div'); j.className = 'join rg';
  box.replaceWith(j);
  swap(j, `<h3>${ico('connect')}${L.T('连接已有的服务器')}</h3><p>${L.T('填服务器地址。公网地址用 https，局域网 IP 用 http；不写会自动补上。')}</p>
    <div class="row2"><input class="fld mono" data-jaddr placeholder="bridge.example.com" spellcheck="false" autocomplete="url" value="${esc(OB.conn && OB.conn.kind === 'remote' ? OB.conn.origin || '' : '')}"><button class="btn pri lg" data-ob="joinGo" data-enter><span class="lb">${L.T('连接')}</span></button></div>
    <div class="ferr" data-jerr hidden></div>
    <div class="ok"><button class="lnk" data-ob="joinBack">${L.T('返回')}</button></div>`, { stagger: 30 });
  setTimeout(() => j.querySelector('input')?.focus({ preventScroll: true }), T(200));
}
// 没写协议时按主机名补——本机 / 局域网补 http://，其余补 https://（与 server-link.cjs 的 isPrivateHost 同一套规则）
function isPrivateHost(host) {
  const h = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (h === '127.0.0.1' || h === 'localhost' || h === '::1' || h.endsWith('.local') || h.endsWith('.localhost')) return true;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (!m) return false;
  const a = Number(m[1]), b = Number(m[2]);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}
function withScheme(raw) {
  const v = raw.trim().replace(/^\/+/, '');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return v;
  const host = v.split(/[/?#]/)[0].replace(/:\d+$/, '');
  return (isPrivateHost(host) ? 'http://' : 'https://') + v;
}
async function joinGo(btn) {
  const i = $('[data-jaddr]', W.hello), errEl = $('[data-jerr]', W.hello);
  const v = i.value.trim();
  const fail = (msg) => { i.classList.add('err'); errEl.textContent = msg; if (errEl.hidden) openH(errEl); };
  if (!v) { fail(L.T('先填服务器地址')); i.focus(); return; }
  i.classList.remove('err'); if (!errEl.hidden) closeH(errEl);
  busyOn(btn);
  try {
    // 连上以后主进程把主窗口切到启动页、再进那台服务器的页面（登录在那边做）
    const r = await D.connection.set({ kind: 'remote', origin: withScheme(v) });
    if (!r || !r.ok) throw new Error((r && r.error) || L.T('连接失败'));
    await busyDone(btn);
  } catch (e) { unbusy(btn); fail(L.tr(errText(e))); }
}

/* ── 「高级」：锚在链接上的一张卡（端口、谁能连接、开机启动、插电在线），每项改了就生效，点外面或 Esc 收起 ── */
let AP = null;
const lanHint = () => {
  if (!OB.lan) return L.T('只有这台电脑自己能打开');
  const first = OB.server && (OB.server.lan || [])[0];
  return first ? L.T('同一网络的手机打开 {url}', { url: `http://${first.address}:${OB.port}` }) : L.T('这台电脑现在没连上局域网');
};
const advSum = () => [L.T('端口 {port}', { port: OB.port }), OB.lan ? L.T('同一网络') : L.T('只有这台'), ...(OB.autoSupported ? [OB.autostart ? L.T('开机启动') : L.T('不自启')] : [])].join(' · ');
function portLine() {
  if (OB.portErr) return `<div class="s bad" data-portline>${esc(OB.portErr)}</div>`;
  if (OB.portNote) return `<div class="s" data-portline>${esc(OB.portNote)}</div>`;
  return `<div class="s" data-portline>${esc(portStatusText())}</div>`;
}
function portStatusText() {
  return { checking: L.T('正在检查…'), free: L.T('空闲，可以用'), self: L.T('本机服务端正在用它'), bridge: L.T('这台电脑上已有另一套 bridge 在用这个端口'), other: L.T('被别的程序占用了'), invalid: L.T('端口要在 1024–65535 之间。') }[OB.portSt] || '';
}
const advRowsHTML = () => `
  <div class="frow"><div class="tx2"><div class="t">${L.T('端口')}</div>${portLine()}</div><input class="fld port${OB.portErr ? ' err' : ''}" data-port value="${esc(OB.port)}" inputmode="numeric" aria-label="${esc(L.T('端口'))}"></div>
  <div class="frow"><div class="tx2"><div class="t">${L.T('谁能连接')}</div><div class="s" data-lanhint>${esc(lanHint())}</div></div><div class="seg" data-hl data-lanseg role="radiogroup"><button role="radio" class="${OB.lan ? 'on' : ''}" aria-checked="${OB.lan}" data-ob="lan:1">${L.T('同一网络')}</button><button role="radio" class="${OB.lan ? '' : 'on'}" aria-checked="${!OB.lan}" data-ob="lan:0">${L.T('只有这台')}</button></div></div>
  ${OB.autoSupported ? `<div class="frow"><div class="tx2"><div class="t">${L.T('开机自动启动')}</div><div class="s">${L.T('登录 Windows 后在托盘里启动')}</div></div><button class="sw" role="switch" data-obsw="autostart" aria-checked="${OB.autostart}" aria-label="${esc(L.T('开机自动启动'))}"><i></i></button></div>` : ''}
  ${OB.keepSupported ? `<div class="frow"><div class="tx2"><div class="t">${L.T('插电时保持在线')}</div><div class="s">${L.T('不让电脑睡着，手机随时连得上')}</div></div><button class="sw" role="switch" data-obsw="keep" aria-checked="${OB.keep}" aria-label="${esc(L.T('插电时保持在线'))}"><i></i></button></div>` : ''}`;
function openAdvPop(anchor) {
  if (!anchor) return;
  if (AP) return closeAdvPop();
  const el = document.createElement('div');
  el.className = 'advpop'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', L.T('这台电脑当服务器时'));
  el.innerHTML = advRowsHTML();
  const cr = localRect($('.choices', W.hello), W.ob);
  el.style.left = cr.x + 'px'; el.style.width = cr.w + 'px';
  W.ob.append(el);
  placeAdvPop(el, anchor);
  anchor.classList.add('open');
  $('.hello', W.hello)?.classList.add('dim');
  anim(el, [{ opacity: 0, transform: 'scale(.92) translateY(8px)' }, { opacity: 1, transform: 'none' }], { dur: SP.pop.dur, ease: SP.pop.easing });
  $$('.frow', el).forEach((r, i) => anim(r, [{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'none' }], { dur: 260, delay: 50 + i * 35, ease: EASE.decel }));
  requestAnimationFrame(() => hlAll(el));
  const out = (e) => { if (!el.contains(e.target) && !anchor.contains(e.target)) closeAdvPop(); };
  const key = (e) => { if (e.key === 'Escape') { closeAdvPop(); anchor.focus?.(); } };
  setTimeout(() => { document.addEventListener('pointerdown', out, true); document.addEventListener('keydown', key, true); });
  AP = { el, anchor, out, key };
  if (OB.portErr) setTimeout(() => el.querySelector('[data-port]')?.focus(), T(200));
}
// 卡的下沿压在链接上方 8px；窗口太矮放不下就贴着顶，链接仍然露在下面
function placeAdvPop(el, anchor) {
  const lr = localRect(anchor, W.ob), cr = localRect($('.choices', W.hello) || anchor, W.ob), h = el.offsetHeight;
  el.style.top = Math.max(48, lr.y - 8 - h) + 'px';
  el.style.transformOrigin = `${lr.x + lr.w / 2 - cr.x}px ${h}px`;
}
function closeAdvPop(instant) {
  if (!AP) return;
  const { el, anchor, out, key } = AP; AP = null;
  document.removeEventListener('pointerdown', out, true); document.removeEventListener('keydown', key, true);
  anchor.classList.remove('open');
  $('.hello', W.hello)?.classList.remove('dim');
  if (instant) { el.remove(); return; }
  anim(el, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(.96)' }], { dur: 120, ease: EASE.accel, fill: 'forwards' }).finished.finally(() => el.remove());
}
function syncAdv() {
  $$('[data-advsum]').forEach((x) => setText(x, advSum()));
  $$('[data-lanhint]').forEach((x) => setText(x, lanHint(), { noWidth: true }));
  $$('[data-portline]').forEach((x) => {
    x.classList.toggle('bad', Boolean(OB.portErr));
    setText(x, OB.portErr || OB.portNote || portStatusText(), { noWidth: true });
  });
  $$('[data-port]').forEach((x) => x.classList.toggle('err', Boolean(OB.portErr)));
}
// 端口探测：auto=true 时，没手改过的端口被占就换成服务端建议的那个
let portSeq = 0, portTimer = 0;
async function probePort(auto) {
  clearTimeout(portTimer);
  const port = Number(OB.port), seq = ++portSeq;
  OB.portErr = '';
  if (!Number.isInteger(port) || port < 1024 || port > 65535) { OB.portSt = 'invalid'; OB.portErr = L.T('端口要在 1024–65535 之间。'); syncAdv(); return; }
  if (typeof setup.probePort !== 'function') { OB.portSt = ''; syncAdv(); return; }
  OB.portSt = 'checking'; syncAdv();
  let r = null;
  try { r = await setup.probePort({ port, allowLan: OB.lan }); } catch {}
  if (seq !== portSeq) return;
  OB.portSt = (r && r.status) || '';
  if ((OB.portSt === 'bridge' || OB.portSt === 'other') && r.suggest) {
    if (auto && !OB.portEdited) {
      OB.portNote = OB.portSt === 'bridge'
        ? L.T('{port} 被另一套 bridge 占着，已经自动换成 {next}', { port, next: r.suggest })
        : L.T('{port} 被别的程序占着，已经自动换成 {next}', { port, next: r.suggest });
      OB.port = r.suggest; OB.portSt = 'free';
      $$('[data-port]').forEach((x) => { x.value = String(OB.port); });
    } else OB.portErr = L.T('端口 {port} 已经被占用，换一个（比如 {suggest}）。', { port, suggest: r.suggest });
  } else if (OB.portSt === 'bridge' || OB.portSt === 'other') OB.portErr = L.T('端口 {port} 已经被占用，换一个。', { port });
  syncAdv();
}

/* ══ 步骤 ══════════════════════════════════════════════════════════ */
function showStep(n, dir = 1) {
  OB.step = n;
  W.hello.hidden = true; W.scroll.hidden = false;
  if (n < S_PHONE) stepsBack();
  syncSteps();
  const cur = swap(W.stage, STEPS[n].html(), { dx: dir * 28, stagger: 36, grow: false, instant: dir === 0 });
  const h = cur.querySelector('.st-h');
  if (h && dir && !RM) anim(h, [{ transform: `translateX(${dir * 14}px)` }, { transform: 'translateX(0)' }], { dur: SP.move.dur, delay: 60, ease: SP.move.easing, comp: 'add' });
  W.scroll.scrollTop = 0;
  STEPS[n].mount?.(cur);
  requestAnimationFrame(() => hlAll(cur));
  renderBootNote();
  footFor(n);
}
function footFor(n) {
  if (MODE !== 'setup' || !STEPS[n]) return;
  const f = STEPS[n].foot();
  W.back.hidden = false; btnLabel(W.back, L.T('返回'));
  W.alt.hidden = true;
  btnLabel(W.next, f.next);
  W.next.classList.toggle('pri', f.pri !== false);          // 一个都没选时「先跳过」不是推荐的那一步，按钮退成浅色
  const up = OB.runtime === 'ready';
  W.next.disabled = !!f.disabled || !up;
  W.back.disabled = false;
  setText(W.sum, !up ? (OB.runtime === 'error' ? L.T('本机服务端没有起来') : OB.restarting ? L.T('正在重启本机服务端…') : L.T('正在启动本机服务端…')) : (f.sum || ''));
}
async function obNext() {
  if (W.busy || W.next.disabled) return;
  const n = OB.step;
  if (n === S_PAGES) { scene(/* 砌一块拱石 */ () => laySeg(2)); showStep(S_PUB, 1); return; }
  if (n === S_PUB) {
    // 选了「先不用」但现在开着：先关掉；临时地址还在申请的照样往下走（服务端那边接着连）
    if ((OB.pub === 'off' || !OB.pub) && OB.pa && OB.pa.mode && OB.pa.mode !== 'off') {
      W.busy = true; busyOn(W.next);
      try { OB.pa = await paCall('set', { mode: 'off' }); unbusy(W.next); } catch (e) { unbusy(W.next); W.busy = false; OB.paErr = errText(e); renderPubErr(); return; }
      W.busy = false;
    }
    scene(/* 砌一块拱石 */ () => laySeg(3)); showStep(S_PHONE, 1); return;
  }
  if (n === S_PHONE) return enterBridge();
}
function obBack() {
  if (W.busy) return;
  const n = OB.step;
  if (n > S_PAGES) return showStep(n - 1, -1);
  // 回到「你好」：进度桥长回大桥，没砌的石头从左往右补回来（服务端已经起来了，不停它）
  W.busy = true;
  scene(/* 进度桥长回大桥 */ async () => {
    anim(W.scroll, [{ opacity: 1 }, { opacity: 0 }], { dur: 140, ease: EASE.accel, fill: 'forwards' }).finished.finally(() => W.scroll.getAnimations().forEach((a) => a.cancel()));
    W.hello.hidden = false; W.hello.innerHTML = helloHTML(); measureGeo();
    setGeo('hero', false, { dur: SP.close.dur, ease: SP.close.easing });
    W.segs.forEach((p, i) => { if (!OB.done[i]) { p.style.strokeDashoffset = 0; anim(p, [{ strokeDashoffset: HIDE }, { strokeDashoffset: 0 }], { dur: 300, delay: 100 + i * 55, ease: EASE.std }); } });
    anim(W.ghost, [{ opacity: 1 }, { opacity: 0 }], { dur: 200, ease: EASE.fade });
    W.ghost.style.opacity = 0;
    await sleep(120);
    renderHello(false);
    $$('.hello > *', W.hello).forEach((c, i) => anim(c, [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }], { dur: SP.move.dur, delay: 160 + i * 60, ease: SP.move.easing }));
    anim(W.lang, [{ opacity: 0 }, { opacity: 1 }], { dur: 300, delay: 300, ease: EASE.fade });
  }).finally(() => { W.busy = false; });
}

const STEPS = [
  null,
  // ① 分页：五块一排，点哪块，它的登录就在下面长出来
  { html: () => `<div data-bootnote hidden></div><div class="st-h"><h2>${L.T('要用哪几个')}</h2><p>${L.T('点要用的那几个，每个都在这里单独登录；没准备好的先「稍后」，之后在设置里接着配。')}</p></div>
      <div class="st-b"><div class="shelf">${PAGE_IDS.map((p) => obTile(p)).join('')}</div><div class="signin"></div></div>`,
    mount: () => renderSignin(true),
    foot: () => ({ next: anySel() ? L.T('下一步') : L.T('先跳过'), sum: sumLine(), pri: anySel() }) },
  // ② 出门在外：两个大选项，其余收起来
  { html: () => `<div data-bootnote hidden></div><div class="st-h"><h2>${L.T('出门在外也要用吗')}</h2><p>${L.T('不在同一个网络时，手机要经一个公网地址连回这台电脑。')}</p></div>
      <div class="st-b">${pubHTML()}</div>`,
    mount: () => { if (OB.runtime === 'ready') loadPublic(); },
    foot: () => ({ next: L.T('下一步'), disabled: OB.paBusy }) },
  // ③ 连上手机：只留一件事——扫码；令牌和地址收进「访问信息」
  { html: () => `<div data-bootnote hidden></div><div class="st-h"><h2>${L.T('用手机扫一下')}</h2><p>${L.T('打开 bridge App，首屏点「扫码连接」；没装 App 就用相机扫，会打开网页版。')}</p></div>
      <div class="st-b">${pairHTML()}${accessAdvHTML()}</div>`,
    mount: () => { if (OB.paired) pairedInstant(); else if (OB.runtime === 'ready') pairStart(); },
    foot: () => ({ next: OB.paired ? L.T('进入 bridge') : L.T('先不连，进入 bridge') }) },
];
const anySel = () => PAGE_IDS.some((p) => OB.sel[p]);
const sumLine = () => {
  if (!anySel()) return L.T('还没选');
  const r = PAGE_IDS.filter((p) => OB.sel[p] && OB.st[p] === 'ready').length, l = PAGE_IDS.filter((p) => OB.sel[p] && OB.st[p] !== 'ready').length;
  return l ? L.T('已就绪 {r} 个 · 还没好 {l} 个', { r, l }) : L.T('已就绪 {r} 个', { r });
};

/* ── 分页卡片与它下面的登录 ── */
const fmtMB = (b) => (b > 0 ? (b / 1048576 >= 10 ? Math.round(b / 1048576) : (b / 1048576).toFixed(1)) + ' MB' : '');
function stText(p) {
  const s = OB.st[p], m = OB.mods && OB.mods[p];
  switch (s) {
    case 'wait': return L.T('正在检查…');
    case 'na': return L.T('这里装不了');
    case 'none': { const sz = fmtMB(m && m.remote && m.remote.size); return sz ? L.T('未安装 · {size}', { size: sz }) : L.T('未安装'); }
    case 'inst': return L.T('安装中…');
    case 'restart': return OB.restarting ? L.T('装好了，正在重启…') : L.T('装好了，重启后能用');
    case 'boot': return L.T('装好了，正在重启…');
    case 'need': return OB.sel[p] ? L.T('待登录') : L.T('已装好');
    case 'busy': return L.T('登录中…');
    case 'ready': return OB.info[p] && OB.info[p].short ? L.T('可用 · {who}', { who: OB.info[p].short }) : L.T('可用');
    case 'later': return L.T('稍后再配');
    default: return '';
  }
}
function obTile(p) {
  const s = OB.st[p], sel = OB.sel[p];
  return `<button class="pt${sel ? ' sel' : ''}${OB.active === p && sel ? ' act' : ''}${s === 'inst' ? ' inst' : ''}" data-pt="${p}" aria-pressed="${sel}"><span class="mw">${mark(p)}<svg class="pr" viewBox="0 0 46 46"><circle cx="23" cy="23" r="21" pathLength="1" style="stroke-dasharray:1 2;stroke-dashoffset:${HIDE}"/></svg></span>
    <span class="ck" data-ck="${p}" role="checkbox" aria-checked="${sel}" aria-label="${esc(L.T('要用 {name}', { name: PAGE_NAME[p] }))}"><svg viewBox="0 0 12 12"><path d="M2.5 6.2 5 8.6 9.6 3.6"/></svg></span>
    <b>${PAGE_NAME[p]}</b><span class="stt${s === 'ready' ? ' ok' : ''}" data-ptst="${p}">${s === 'ready' ? '<svg class="okc" viewBox="0 0 13 13"><path d="M2.5 6.8 5.3 9.4 10.5 3.8" pathLength="1" style="stroke-dashoffset:0"/></svg>' : ''}<span>${esc(stText(p))}</span></span></button>`;
}
function refreshTile(p) {
  const el = $(`[data-pt="${p}"]`, W.stage); if (!el) return;
  const s = OB.st[p];
  el.classList.toggle('sel', OB.sel[p]); el.classList.toggle('act', OB.active === p && OB.sel[p]); el.classList.toggle('inst', s === 'inst');
  el.setAttribute('aria-pressed', String(OB.sel[p]));
  $(`[data-ck="${p}"]`, el).setAttribute('aria-checked', String(OB.sel[p]));
  const stt = $(`[data-ptst="${p}"]`, el), ok = s === 'ready';
  if (ok && !stt.querySelector('.okc')) { stt.insertAdjacentHTML('afterbegin', '<svg class="okc" viewBox="0 0 13 13"><path d="M2.5 6.8 5.3 9.4 10.5 3.8" pathLength="1"/></svg>'); draw(stt.querySelector('.okc path'), { dur: 380, ease: EASE.decel }); }
  if (!ok) stt.querySelector('.okc')?.remove();
  stt.classList.toggle('ok', ok);
  setText(stt.querySelector('span'), stText(p), { noWidth: true });
  if (OB.step === S_PAGES) footFor(S_PAGES);
}
const errLine = (p) => (OB.err[p] ? `<div class="ferr">${esc(OB.err[p])}</div>` : '') + (OB.warn[p] ? `<div class="fwarn">${esc(OB.warn[p])}</div>` : '');
function signinHTML(p) {
  const s = OB.st[p], m = OB.mods && OB.mods[p];
  const head = `<h4>${mark(p)}${PAGE_NAME[p]}<span class="hd2">${esc(pinfo(p))}</span></h4>`;
  const later = `<button class="btn ghost" data-ob="later">${L.T('稍后')}</button>`;
  if (s === 'wait') return head + `<p class="pd"><span class="stline"><svg class="spin" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>${OB.runtime === 'ready' ? L.T('正在读它现在的状态…') : L.T('本机服务端起来以后，就在这里接着装和登录。')}</span></p><div class="acts"><span class="sp"></span>${later}</div>`;
  if (s === 'ready') {
    const i = OB.info[p] || {};
    return head + `<div class="done">${ico('check')}<span>${esc(i.long || L.T('已接好'))}</span><span class="sp"></span>${p === 'claude' || p === 'dimensio' || p === 'studio' ? `<button class="lnk" data-ob="redo:${p}">${L.T('换一个')}</button>` : ''}</div>${errLine(p)}`;
  }
  if (s === 'na') {
    const why = (m && (m.error || (m.remote && m.remote.reason))) || L.T('这一版的 bridge 不带它');
    return head + `<p class="pd">${L.T('这台服务端不能在这里装它：{why}。之后在「设置 › 扩展」里看看。', { why: esc(L.tr(why)) })}</p><div class="acts"><span class="sp"></span>${later}</div>`;
  }
  if (s === 'none' || s === 'inst') {
    const sz = fmtMB(m && m.remote && m.remote.size);
    const desc = { codex: L.T('先装 Codex 扩展，再用 ChatGPT 账号登录。'), agy: L.T('先装 Antigravity 扩展（不含 agy 程序本身），再用 Google 账号登录。'), dimensio: L.T('先装 dimensio 扩展，再给它一个模型服务的 Key。'), studio: L.T('先装 Media Studio 扩展，再接一个 Gemini API Key 或 Google 云。') }[p];
    return head + `<p class="pd">${desc}</p>
      ${s === 'inst' ? `<div class="prog"><i data-ibar style="--v:${OB.prog[p] || 0}"></i></div>` : ''}${errLine(p)}
      <div class="acts">${later}<span class="sp"></span><button class="btn pri" data-ob="install:${p}" ${s === 'inst' ? 'disabled' : ''}><span class="lb">${s === 'inst' ? L.T('正在安装…') : sz ? L.T('安装扩展 · {size}', { size: sz }) : L.T('安装扩展')}</span></button></div>`;
  }
  if ((s === 'restart' && OB.restarting) || s === 'boot') return head + `<p class="pd"><span class="stline"><svg class="spin" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>${L.T('扩展装好了，本机服务端重启一次就能用（十几秒）。')}</span></p><div class="acts"><span class="sp"></span>${later}</div>`;
  if (s === 'restart') return head + `<p class="pd">${L.T('扩展装好了，本机服务端重启一次就能用（十几秒）。')}</p><div class="acts">${later}<span class="sp"></span><button class="btn pri" data-ob="restartNow"><span class="lb">${L.T('重启本机服务端')}</span></button></div>`;
  const busyNow = s === 'busy';
  if (p === 'claude') {
    const login = OB.server && OB.server.claude && OB.server.claude.login;
    return head + `<p class="pd">${L.T('二选一：Claude 订阅（Pro / Max）的令牌，或 Anthropic API Key（按用量计费）。')}</p>
      <div class="seg" data-hl data-clhow role="radiogroup" style="margin-top:12px"><button role="radio" class="${OB.claudeHow === 'token' ? 'on' : ''}" aria-checked="${OB.claudeHow === 'token'}" data-ob="clHow:token">${L.T('订阅令牌')}</button><button role="radio" class="${OB.claudeHow === 'apiKey' ? 'on' : ''}" aria-checked="${OB.claudeHow === 'apiKey'}" data-ob="clHow:apiKey">${L.T('API Key')}</button></div>
      <div class="pr2"><input class="fld mono${OB.err.claude ? ' err' : ''}" data-clin placeholder="${OB.claudeHow === 'token' ? 'sk-ant-oat01-…' : 'sk-ant-api03-…'}" spellcheck="false" autocomplete="off" aria-label="${esc(OB.claudeHow === 'token' ? L.T('Claude 订阅令牌') : L.T('Anthropic API Key'))}"></div>
      ${errLine(p)}
      ${OB.claudeHow === 'apiKey' ? `<p class="pd">${L.T('换成 API Key 时本机服务端会重启一次。')}</p>` : ''}
      ${login ? `<p class="pd">${L.T('这台电脑登录过 Claude Code，不填也能用（用的就是那个账号）。')} <button class="lnk" data-ob="useLogin">${L.T('就用它')}</button></p>` : ''}
      <div class="acts">${OB.claudeHow === 'token' ? `<span class="cmd">claude setup-token<button data-copy2="claude setup-token" aria-label="${esc(L.T('复制命令'))}">${ico('copy', 's14')}</button></span>` : `<button class="lnk" data-ob="openConsole">${L.T('打开 Anthropic 控制台')}</button>`}<span class="sp"></span>${later}<button class="btn pri" data-ob="sign:claude" data-enter ${busyNow ? 'disabled' : ''}><span class="lb">${L.T('验证')}</span></button></div>`;
  }
  if (p === 'codex') {
    const f = OB.flow.codex;
    if (f && f.userCode) return head + `<p class="pd">${L.T('在打开的网页里登 ChatGPT，再输入下面这串码。打不开时先在 ChatGPT「设置 › 安全」里打开「设备码登录」。')}</p>
      <div class="pr2"><span class="addr" style="flex:1"><span class="u"><i>${esc(f.userCode)}</i></span><button class="btn sm" data-copy2="${esc(f.userCode)}"><span class="lb">${L.T('复制')}</span></button></span></div>
      <div class="linkline">${esc(f.verificationUrl || '')}</div>${errLine(p)}
      <div class="acts"><span class="stline"><svg class="spin" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>${L.T('等你在浏览器里登录完…')}</span><span class="sp"></span><button class="btn ghost" data-ob="later">${L.T('稍后')}</button><button class="btn" data-ob="openFlow:codex">${ico('external', 's14')}<span class="lb">${L.T('打开登录页')}</span></button></div>`;
    return head + `<p class="pd">${L.T('在浏览器里登一下 ChatGPT 账号，回来就能用。之后在设置里能再加几个号轮换。')}</p>${errLine(p)}
      <div class="acts">${later}<span class="sp"></span><button class="btn pri" data-ob="sign:codex" ${busyNow ? 'disabled' : ''}><span class="lb">${L.T('用 ChatGPT 登录')}</span></button></div>`;
  }
  if (p === 'agy') {
    const f = OB.flow.agy;
    if (f && f.url) return head + `<p class="pd">${f.mode === 'cli' ? L.T('在打开的网页里登 Google 账号，授权完把浏览器最后跳到的地址（或页面上的授权码）粘到下面。') : L.T('在打开的网页里登 Google 账号，授权完这里会自己接上。')}</p>
      <div class="linkline">${esc(f.url)}</div>
      ${f.mode === 'cli' ? `<div class="pr2"><input class="fld mono${OB.err.agy ? ' err' : ''}" data-agyin placeholder="http://localhost/…?code=…" spellcheck="false" autocomplete="off" aria-label="${esc(L.T('回调地址或授权码'))}"><button class="btn pri" data-ob="agyFinish" data-enter><span class="lb">${L.T('完成')}</span></button></div>` : ''}${errLine(p)}
      <div class="acts">${f.mode === 'cli' ? '' : `<span class="stline"><svg class="spin" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>${L.T('等你在浏览器里登录完…')}</span>`}<span class="sp"></span>${later}<button class="btn" data-ob="openFlow:agy">${ico('external', 's14')}<span class="lb">${L.T('再打开一次')}</span></button></div>`;
    return head + `<p class="pd">${L.T('在浏览器里登一下 Google 账号，回来就能用。之后在设置里能再加几个号轮换。')}</p>${errLine(p)}
      <div class="acts">${later}<span class="sp"></span><button class="btn pri" data-ob="sign:agy" ${busyNow ? 'disabled' : ''}><span class="lb">${L.T('用 Google 登录')}</span></button></div>`;
  }
  if (p === 'dimensio') return head + `<p class="pd">${L.T('挑一家模型服务，填它的 API Key。之后在模型中心能再加别家。')}</p>
      <div class="chips" data-hl data-dmchips>${DM.map((x) => `<button class="${OB.dmPick === x.id ? 'on' : ''}" data-ob="dm:${x.id}">${esc(x.name())}</button>`).join('')}</div>
      <div class="pr2"><input class="fld mono${OB.err.dimensio ? ' err' : ''}" placeholder="${esc(L.T('{name} 的 API Key', { name: dmOf(OB.dmPick).name() }))}" data-dmin spellcheck="false" autocomplete="off"></div>${errLine(p)}
      <div class="acts"><span class="sp"></span>${later}<button class="btn pri" data-ob="sign:dimensio" data-enter ${busyNow ? 'disabled' : ''}><span class="lb">${L.T('验证')}</span></button></div>`;
  return head + `<p class="pd">${L.T('图像、视频、配音、音乐都从这里出。两种接法选一个。')}</p>
      <div class="seg" data-hl data-sthow role="radiogroup" style="margin-top:12px"><button role="radio" class="${OB.studioHow === 'key' ? 'on' : ''}" aria-checked="${OB.studioHow === 'key'}" data-ob="stHow:key">${L.T('Gemini API Key')}</button><button role="radio" class="${OB.studioHow === 'vertex' ? 'on' : ''}" aria-checked="${OB.studioHow === 'vertex'}" data-ob="stHow:vertex">${L.T('Google 云（Vertex）')}</button></div>
      ${OB.studioHow === 'key'
        ? `<div class="pr2"><input class="fld mono${OB.err.studio ? ' err' : ''}" placeholder="AIza…" data-stin spellcheck="false" autocomplete="off" aria-label="${esc(L.T('Gemini API Key'))}"></div>`
        : `<p class="pd">${L.T('选一份 Google 云服务账号的 JSON 密钥文件（项目 ID 就在里面）。')}</p><input type="file" accept=".json,application/json" data-stfile hidden>`}
      ${errLine(p)}
      <div class="acts">${OB.studioHow === 'key' ? `<button class="lnk" data-ob="openAiStudio">${L.T('去 Google AI Studio 拿 Key')}</button>` : ''}<span class="sp"></span>${later}<button class="btn pri" data-ob="sign:studio" data-enter ${busyNow ? 'disabled' : ''}><span class="lb">${OB.studioHow === 'key' ? L.T('验证') : L.T('选择 JSON 文件…')}</span></button></div>`;
}
const caretX = (tile) => tile.offsetLeft + tile.offsetWidth / 2;
// 登录面板：第一次从卡片下面长出来（小三角对着那块卡）；换卡时三角滑过去、面板内容原地换
function renderSignin(instant) {
  const box = $('.signin', W.stage); if (!box) return;
  const p = OB.active;
  if (!p || !OB.sel[p]) {
    const pnl = box.querySelector('.panel');
    if (pnl && !instant) { anim(box, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-6px) scale(.98)' }], { dur: 150, ease: EASE.accel }).finished.then(() => { if (!OB.active || !OB.sel[OB.active]) box.innerHTML = ''; }, () => {}); }
    else box.innerHTML = '';
    return;
  }
  const tile = $(`[data-pt="${p}"]`, W.stage);
  const pnl = box.querySelector('.panel');
  // 面板重画（报错、换状态）时，输入框里已经填的留着
  const kept = {};
  if (pnl) for (const i of $$('input.fld, textarea.fld', pnl)) { const k = [...i.attributes].find((a) => a.name.startsWith('data-'))?.name; if (k && i.value) kept[k] = i.value; }
  const restore = () => { for (const [k, v] of Object.entries(kept)) { const i = box.querySelector(`.panel > .v [${k}]`); if (i && !i.value) i.value = v; } };
  if (!pnl || instant) {
    box.innerHTML = `<i class="caret"></i><div class="panel rg"><div class="v">${signinHTML(p)}</div></div>`;
    placeCaret(tile, true);
    if (!instant) { const np = box.querySelector('.panel'); np.style.transformOrigin = `${caretX(tile)}px 0`; anim(np, [{ opacity: 0, transform: 'scale(.96) translateY(-8px)' }, { opacity: 1, transform: 'none' }], { dur: SP.pop.dur, ease: SP.pop.easing }); }
  } else {
    swap(pnl, signinHTML(p), { stagger: 22 });
    placeCaret(tile, false);
  }
  if (pnl && pnl.dataset.for === p) restore();
  box.querySelector('.panel').dataset.for = p;
  requestAnimationFrame(() => hlAll(box));
  setTimeout(() => box.querySelector('input:not([disabled]):not([type=file])')?.focus({ preventScroll: true }), T(140));
}
// 面板里只换内容、不重放进场（状态从「装好了」变成「待登录」这类）
function refreshPanel(p) { if (OB.active === p && OB.sel[p] && OB.step === S_PAGES) renderSignin(false); }
function placeCaret(tile, instant) {
  const c = $('.signin .caret', W.stage); if (!c || !tile) return;
  const x = caretX(tile), x0 = parseFloat(c.style.left);
  c.style.left = x + 'px';
  if (!instant && !isNaN(x0) && Math.abs(x - x0) > 1) anim(c, [{ transform: `translateX(${x0 - x}px) rotate(45deg)` }, { transform: 'rotate(45deg)' }], { dur: SP.move.dur, ease: SP.move.easing });
}
const nextPending = (after) => { const list = PAGE_IDS.filter((p) => OB.sel[p] && !['ready', 'later', 'na'].includes(OB.st[p])); return list.find((p) => PAGE_IDS.indexOf(p) > PAGE_IDS.indexOf(after)) || list[0] || null; };
function setActive(p) {
  const prev = OB.active; OB.active = p;
  if (prev && prev !== p) refreshTile(prev);
  if (p) refreshTile(p);
  renderSignin(false);
}
function setSt(p, s) { OB.st[p] = s; refreshTile(p); }

// 读各分页的现状：扩展装没装（/api/modules）、登没登（各自的号池 / 模型中心 / Claude 号池）
let pagesSeq = 0;
async function loadPages() {
  const seq = ++pagesSeq;
  const safe = (op, body) => api(op, body).catch(() => null);
  const [mods, acc, agents] = await Promise.all([safe('modules.list'), safe('claude.accounts'), safe('agents.list')]);
  if (seq !== pagesSeq) return;
  const list = (mods && mods.modules) || [];
  OB.mods = {};
  for (const p of ['codex', 'agy', 'dimensio', 'studio']) OB.mods[p] = list.find((m) => m.id === MOD_ID[p]) || null;
  // Claude：号池里有令牌、配了 API Key、或这台电脑登录过 Claude Code，都算能用
  if (!['busy', 'later'].includes(OB.st.claude)) {
    const accs = (acc && acc.accounts) || [];
    const tok = accs.find((a) => a.active && a.hasToken) || accs.find((a) => a.hasToken);
    const login = OB.server && OB.server.claude && OB.server.claude.login;
    if (tok) { OB.st.claude = 'ready'; OB.info.claude = { short: L.T('订阅'), long: L.T('号池里有订阅令牌（尾号 {tail}）', { tail: tok.tokenTail || '—' }) }; }
    else if (acc && /^(config|env|desktop)$/.test(acc.apiKeyMode || '')) { OB.st.claude = 'ready'; OB.info.claude = { short: 'API', long: L.T('用的是 Anthropic API Key') }; }
    else if (login && OB.info.claude && OB.info.claude.login) { OB.st.claude = 'ready'; }
    else OB.st.claude = 'need';
  }
  const checks = [];
  for (const p of ['codex', 'agy', 'dimensio', 'studio']) {
    if (['inst', 'busy', 'later'].includes(OB.st[p]) || (OB.st[p] === 'ready' && OB.info[p])) continue;
    const m = OB.mods[p];
    if (!mods) { OB.st[p] = 'na'; continue; }
    if (!m) OB.st[p] = 'na';
    else if (m.job && m.job.phase !== 'error') OB.st[p] = 'inst';
    else if (m.loaded) { OB.st[p] = 'need'; checks.push(p); }
    else if (m.pending && m.pending.action === 'install') OB.st[p] = 'restart';
    else if (m.remote && (m.remote.action === 'install' || m.remote.action === 'update')) OB.st[p] = 'none';
    else OB.st[p] = 'na';
    if (m && m.job && m.job.phase === 'error') OB.err[p] = L.tr(m.job.error || '');
  }
  await Promise.all(checks.map(async (p) => {
    const ok = await signedIn(p, agents);
    if (seq !== pagesSeq) return;
    if (ok) { OB.st[p] = 'ready'; OB.info[p] = ok; }
  }));
  if (seq !== pagesSeq) return;
  PAGE_IDS.forEach((p) => refreshTile(p));
  if (OB.active) refreshPanel(OB.active);
  // 刚重启过：装好待重启的那几个接着登录
}
async function signedIn(p, agents) {
  try {
    if (p === 'codex') { const r = await api('codex.pool'); const a = (r.accounts || []).find((x) => x.loggedIn); return a ? { short: a.email || 'ChatGPT', long: L.T('已登录 ChatGPT（{who}）', { who: a.email || a.label || '—' }) } : null; }
    if (p === 'agy') { const r = await api('agy.pool'); const a = (r.accounts || [])[0]; return a || r.localAuthed ? { short: (a && (a.email || a.label)) || 'Google', long: L.T('已登录 Google 账号（{who}）', { who: (a && (a.email || a.label)) || L.T('这台电脑上的') }) } : null; }
    if (p === 'dimensio') { const r = await api('hub.get'); const s = (r.services || []).find((x) => (x.agents || []).includes('dimensio')); return s ? { short: s.name, long: L.T('已接上 {name}', { name: s.name }) } : null; }
    if (p === 'studio') { const a = ((agents && agents.agents) || []).find((x) => x.id === 'studio'); return a && a.authed ? { short: '', long: L.T('已接上媒体服务') } : null; }
  } catch {}
  return null;
}

// 装扩展：卡片上那枚标外面一圈就是进度条（真实的下载字节），面板里一条细线同步走；走满时标收一下再弹回
async function installPage(p, btn) {
  OB.err[p] = ''; OB.prog[p] = 0;
  setSt(p, 'inst'); refreshPanel(p);
  if (btn) { btnLabel(btn, L.T('正在安装…')); btn.disabled = true; }
  const ring = () => $(`[data-pt="${p}"] .pr circle`, W.stage);
  const show = (f) => {
    OB.prog[p] = f;
    const r = ring(); if (r) { r.style.transition = `stroke-dashoffset var(--spd) var(--sp)`; r.style.strokeDashoffset = f <= 0 ? HIDE : 1 - f; }
    const bar = $('[data-ibar]', W.stage); if (bar && OB.active === p) bar.style.setProperty('--v', f);
  };
  show(.04);
  let r;
  try { r = await api('modules.install', { id: MOD_ID[p] }); }
  catch (e) { OB.err[p] = errText(e); setSt(p, 'none'); refreshPanel(p); return; }
  if (r.started) {
    for (;;) {
      await new Promise((res) => setTimeout(res, 1500));
      let list;
      try { list = await api('modules.list'); } catch { continue; }
      const m = (list.modules || []).find((x) => x.id === MOD_ID[p]);
      OB.mods[p] = m || OB.mods[p];
      const j = m && m.job;
      if (j && j.phase === 'error') { OB.err[p] = L.tr(j.error || L.T('没装上')); setSt(p, 'none'); refreshPanel(p); return; }
      if (j) { show(j.phase === 'prepare' ? .06 : j.phase === 'install' ? .94 : j.total ? clamp(.06 + .86 * (j.received / j.total), .06, .92) : .3); continue; }
      if (m && (m.loaded || (m.pending && m.pending.action === 'install'))) break;
      OB.err[p] = L.T('没装上'); setSt(p, 'none'); refreshPanel(p); return;
    }
  }
  show(1);
  await scene(/* 安装扩展：标外面一圈走满 */ async () => {
    await sleep(SP.move.dur);
    const mw = $(`[data-pt="${p}"] .mw`, W.stage), rg = ring();
    if (mw) anim(mw, [{ transform: 'scale(1)' }, { transform: 'scale(.88)', offset: .3 }, { transform: 'scale(1)' }], { dur: SP.pop.dur, ease: 'cubic-bezier(.3,1.5,.5,1)' });
    if (rg) anim(rg.closest('svg'), [{ opacity: 1, transform: 'rotate(-90deg) scale(1)' }, { opacity: 0, transform: 'rotate(-90deg) scale(1.14)' }], { dur: 380, ease: EASE.decel });
    await sleep(120);
  });
  setSt(p, 'restart'); refreshPanel(p);
  scheduleRestart();
}
// 扩展装好要重启一次服务端才生效（没有热加载）：等手上所有安装都走完，一起重启一次
function scheduleRestart() {
  if (PAGE_IDS.some((p) => OB.st[p] === 'inst') || OB.restarting) return;
  if (!PAGE_IDS.some((p) => OB.st[p] === 'restart')) return;
  OB.restarting = true; OB.awaiting = true;
  PAGE_IDS.forEach((p) => { if (OB.st[p] === 'restart') { OB.st[p] = 'boot'; refreshTile(p); } });
  if (OB.active) refreshPanel(OB.active);
  setBootChip('starting'); footFor(OB.step);
  Promise.resolve(D.runtime?.restart?.()).catch(() => {});
}

// 各分页的登录：都打真接口；成了砌勾，不成就把原因写在输入框下面
async function signPage(p, btn) {
  OB.err[p] = ''; OB.warn[p] = '';
  const fail = (msg) => { OB.err[p] = msg; unbusy(btn); setSt(p, 'need'); refreshPanel(p); };
  const ok = async (info) => {
    OB.info[p] = info;
    await busyDone(btn);
    setSt(p, 'ready');
    const nx = nextPending(p);
    if (nx) { await sleep(360); setActive(nx); } else refreshPanel(p);
  };
  if (p === 'claude') {
    const value = ($('[data-clin]', W.stage)?.value || '').trim().replace(/\s+/g, '');
    const kind = OB.claudeHow;
    const shape = !value ? L.T('先填上订阅令牌或 API Key')
      : kind === 'token' ? (/^sk-ant-api/i.test(value) ? L.T('这是 API Key，不是订阅令牌：切到「API Key」再填。') : !/^sk-ant-oat/i.test(value) ? L.T('这不像订阅令牌：应该以 sk-ant-oat01- 开头（claude setup-token 生成的那一长串）。') : '')
      : (/^sk-ant-oat/i.test(value) ? L.T('这是订阅令牌，不是 API Key：切到「订阅令牌」再填。') : !/^sk-ant-/i.test(value) ? L.T('这不像 Anthropic API Key：应该以 sk-ant-api 开头。') : '');
    if (shape) return fail(shape);
    busyOn(btn); setSt(p, 'busy');
    let chk = null;
    try { chk = await setup.checkClaude({ kind, value }); } catch (e) { chk = { verdict: 'unknown', error: errText(e) }; }
    if (chk && chk.verdict === 'invalid') return fail(L.tr(chk.error || L.T('Anthropic 不认这个凭据')));
    const warn = chk && chk.verdict === 'unknown' ? L.T('没能联网验证（{reason}），已先保存。进 bridge 后发一条消息试试。', { reason: L.tr(chk.error || '') }) : '';
    try {
      if (kind === 'token') {
        const r = await api('claude.add', { label: 'Claude', token: value });
        if (r.id && !r.active) await api('claude.active', { id: r.id });
        OB.warn[p] = warn;
        return ok({ short: L.T('订阅'), long: L.T('订阅令牌已加进号池（尾号 {tail}）', { tail: value.slice(-4) }) });
      }
      // API Key 只在配置文件里，改了要重启一次服务端
      const r = await setup.init({ claude: { kind: 'apiKey', value } });
      if (r && r.cancelled) return fail(L.tr(r.message || ''));
      OB.restarting = true; OB.awaiting = true; setBootChip('starting'); footFor(OB.step);
      OB.warn[p] = warn;
      return ok({ short: 'API', long: L.T('已接上 Anthropic API Key（尾号 {tail}）', { tail: value.slice(-4) }) });
    } catch (e) { return fail(errText(e)); }
  }
  if (p === 'codex') {
    busyOn(btn); setSt(p, 'busy');
    let f;
    try { f = (await api('codex.loginStart', {})).flow; } catch (e) { return fail(errText(e)); }
    if (!f || !f.flowId) return fail(L.T('没拿到登录码'));
    OB.flow.codex = f; unbusy(btn); refreshPanel(p);
    if (f.verificationUrl) openUrl(f.verificationUrl);
    return pollCodex(f.flowId);
  }
  if (p === 'agy') {
    busyOn(btn); setSt(p, 'busy');
    let r;
    try { r = await api('agy.oauthStart', {}); } catch (e) { return fail(errText(e)); }
    if (!r.flowId || !r.url) return fail(L.T('没拿到登录地址'));
    OB.flow.agy = r; unbusy(btn); refreshPanel(p);
    openUrl(r.url);
    if (r.mode !== 'cli') pollAgy(r.flowId);
    return;
  }
  if (p === 'dimensio') {
    const key = ($('[data-dmin]', W.stage)?.value || '').trim();
    if (!key) return fail(L.T('先填 API Key'));
    const pv = dmOf(OB.dmPick);
    busyOn(btn); setSt(p, 'busy');
    try {
      const det = await api('hub.detect', { draft: { baseUrl: pv.url, key } });
      const c = det.conn || {};
      const text = (det.models || []).filter((m) => m.kind === 'text');
      if (!text.length) return fail(L.T('这个 Key 没列出可用的文本模型'));
      const r = await api('hub.create', {
        name: c.name || pv.name(), baseUrl: c.baseUrl || pv.url, kind: c.kind || 'openai',
        ...(c.authStyle ? { authStyle: c.authStyle } : {}), ...(Array.isArray(c.headers) && c.headers.length ? { headers: c.headers } : {}),
        key, catalog: det.models, ...(det.media ? { media: det.media } : {}),
        assign: text.slice(0, 24).map((m) => ({ id: m.id, agents: ['dimensio'] })),
      });
      const name = (r.service && r.service.name) || c.name || pv.name();
      return ok({ short: name, long: L.T('已接上 {name} · {n} 个模型', { name, n: Math.min(text.length, 24) }) });
    } catch (e) { return fail(errText(e)); }
  }
  if (p === 'studio') {
    if (OB.studioHow === 'vertex') { $('[data-stfile]', W.stage)?.click(); return; }
    const key = ($('[data-stin]', W.stage)?.value || '').trim();
    if (!key) return fail(L.T('先填 API Key'));
    busyOn(btn); setSt(p, 'busy');
    return studioSave({ apiKey: key, test: true }, btn, ok, fail, L.T('已接上 Gemini API Key（尾号 {tail}）', { tail: key.slice(-4) }));
  }
}
async function studioSave(body, btn, ok, fail, long) {
  try {
    const r = await api('vertex.set', body);
    const tr = r.test && (body.apiKey ? r.test.apiKey : r.test.vertex);
    if (tr && tr.ok === false) return fail(L.tr(tr.error || tr.reason || L.T('Google 不认这个凭据')));
    const im = await api('studio.importVertex', {}).catch(() => null);
    const items = (im && im.items) || [];
    if (items.length && !items.some((x) => x.ok)) return fail(L.tr(items[0].reason || L.T('媒体服务没导入成功')));
    return ok({ short: '', long });
  } catch (e) { return fail(errText(e)); }
}
async function studioFile(file) {
  const p = 'studio', btn = $('[data-ob="sign:studio"]', W.stage);
  OB.err[p] = '';
  const fail = (msg) => { OB.err[p] = msg; unbusy(btn); setSt(p, 'need'); refreshPanel(p); };
  const ok = async (info) => { OB.info[p] = info; await busyDone(btn); setSt(p, 'ready'); const nx = nextPending(p); if (nx) { await sleep(360); setActive(nx); } else refreshPanel(p); };
  let text = '', proj = '';
  try { text = await file.text(); proj = JSON.parse(text).project_id || ''; } catch { return fail(L.T('这不是一份服务账号 JSON')); }
  busyOn(btn); setSt(p, 'busy');
  return studioSave({ credentials: text, ...(proj ? { project: proj } : {}), test: true }, btn, ok, fail, L.T('已接上 Google 云（{project}）', { project: proj || '—' }));
}
async function pollCodex(flowId) {
  for (;;) {
    await new Promise((r) => setTimeout(r, 2000));
    if (!OB.flow.codex || OB.flow.codex.flowId !== flowId) return;
    let f;
    try { f = (await api('codex.loginStatus', { flowId })).flow; } catch { continue; }
    if (!f) continue;
    if (f.state === 'done' || f.state === 'duplicate') {
      OB.flow.codex = null;
      const info = await signedIn('codex');
      OB.info.codex = info || { short: 'ChatGPT', long: L.T('已登录 ChatGPT') };
      setSt('codex', 'ready'); refreshPanel('codex');
      return;
    }
    if (['failed', 'cancelled', 'expired'].includes(f.state)) {
      OB.flow.codex = null; OB.err.codex = f.state === 'expired' ? L.T('登录码过期了，再点一次') : L.tr(f.error || L.T('没登上'));
      setSt('codex', 'need'); refreshPanel('codex');
      return;
    }
  }
}
async function pollAgy(flowId) {
  for (;;) {
    await new Promise((r) => setTimeout(r, 1500));
    if (!OB.flow.agy || OB.flow.agy.flowId !== flowId) return;
    let s;
    try { s = await api('agy.oauthStatus', { id: flowId }); } catch { continue; }
    if (s.status === 'done') { OB.flow.agy = null; agyDone(s.account); return; }
    if (s.status === 'error' || s.status === 'expired') { OB.flow.agy = null; OB.err.agy = s.status === 'expired' ? L.T('授权过期了，再点一次') : L.tr(s.error || L.T('没登上')); setSt('agy', 'need'); refreshPanel('agy'); return; }
  }
}
function agyDone(a) {
  const who = (a && (a.email || a.label)) || 'Google';
  OB.info.agy = { short: who, long: L.T('已登录 Google 账号（{who}）', { who }) };
  setSt('agy', 'ready'); refreshPanel('agy');
}
async function agyFinish(btn) {
  const f = OB.flow.agy, input = ($('[data-agyin]', W.stage)?.value || '').trim();
  if (!f) return;
  if (!input) { OB.err.agy = L.T('先把地址或授权码粘进来'); refreshPanel('agy'); return; }
  busyOn(btn);
  try { const r = await api('agy.oauthFinish', { flowId: f.flowId, input }); OB.flow.agy = null; await busyDone(btn); agyDone(r.account); }
  catch (e) { unbusy(btn); OB.err.agy = errText(e); refreshPanel('agy'); }
}
function cancelFlow(p) {
  const f = OB.flow[p]; if (!f) return;
  OB.flow[p] = null;
  if (p === 'codex') api('codex.loginCancel', { flowId: f.flowId }).catch(() => {});
  if (p === 'agy') api('agy.oauthCancel', { flowId: f.flowId }).catch(() => {});
}

/* ── 出门在外：临时地址当场申请；不知道要多久，就越走越慢，拿到了地址从模糊里显出来 ── */
const paCall = (op, body) => {
  if (typeof setup.publicAccess !== 'function') return Promise.reject(new Error(L.T('这个版本的客户端还不支持在这里设置公网访问')));
  return setup.publicAccess({ op, body }).then((r) => { if (r && r.error && !r.mode) throw new Error(L.tr(r.error)); return r; });
};
const paLocked = () => Boolean(OB.pa && OB.pa.managedBy && OB.pa.managedBy.locked);
const quickOff = () => paLocked() || (OB.pa && OB.pa.available === false);
function pubHTML() {
  const pa = OB.pa, port = (pa && pa.port) || OB.port;
  const opt = (m, b, s, extra = '', dis = false) => `<div class="opt${OB.pub === m ? ' on' : ''}" role="radio" tabindex="${dis ? -1 : 0}" aria-checked="${OB.pub === m}" aria-disabled="${dis}" data-ob="pub:${m}"><span class="rd"></span><span class="b"><b>${b}</b><span>${s}</span>${extra}</span></div>`;
  const quickRes = `<span class="res" data-pubres ${OB.pub === 'quick' && (OB.paBusy || (pa && pa.mode === 'quick')) ? '' : 'hidden'}>${quickResHTML()}</span>`;
  return `<div class="opts" data-opts role="radiogroup">
      ${opt('quick', L.T('要，给我一个临时地址'), L.T('马上能用、不用注册；服务端重启后地址会变。'), quickRes, quickOff())}
      ${opt('off', L.T('先不用，只在家里用'), L.T('手机和这台电脑在同一个网络里才连得上。之后在设置里随时打开。'))}
    </div>
    ${paLocked() ? `<div class="fwarn" style="margin:10px 4px 0">${esc(L.tr(pa.hint || ''))}</div>` : ''}
    <div class="ferr" data-paerr ${OB.paErr ? '' : 'hidden'} style="margin:10px 4px 0">${esc(OB.paErr)}</div>
    <div class="adv${OB.otherOpen ? ' open' : ''}"><button data-ob="other">${CHEV}<span>${L.T('其它方式')}</span><span class="v">${L.T('自己的域名、反向代理')}</span></button>
      <div class="in" ${OB.otherOpen ? '' : 'hidden'}><div><div class="opts">
        ${opt('token', L.T('自己的域名（Cloudflare 隧道）'), L.T('地址固定，需要一个托管在 Cloudflare 的域名。'),
          `<span class="res" data-tokres ${OB.pub === 'token' ? '' : 'hidden'}><textarea class="fld mono" rows="2" data-tunneltok placeholder="${esc(L.T('隧道令牌 eyJ…'))}" spellcheck="false"></textarea><input class="fld mono" data-tunnelurl placeholder="https://bridge.example.com" style="margin-top:8px" spellcheck="false" value="${esc((pa && pa.configuredUrl) || '')}"><span class="stline" style="margin-top:8px">${L.T('隧道的 Public Hostname 服务填 http://localhost:{port}。', { port })}</span><span class="acts" style="display:flex;margin-top:10px"><span class="sp"></span><button class="btn sm pri" data-ob="pubSave:token"><span class="lb">${L.T('保存')}</span></button></span></span>`, paLocked())}
        ${opt('manual', L.T('已有反向代理'), L.T('Nginx、Caddy 之类已经把你的域名转到这台电脑的 {port} 端口。', { port }),
          `<span class="res" data-manres ${OB.pub === 'manual' ? '' : 'hidden'}><input class="fld mono" data-manurl placeholder="https://bridge.example.com" spellcheck="false" value="${esc((pa && pa.configuredUrl) || '')}"><span class="acts" style="display:flex;margin-top:10px"><span class="sp"></span><button class="btn sm pri" data-ob="pubSave:manual"><span class="lb">${L.T('保存')}</span></button></span></span>`)}
      </div></div></div></div>`;
}
function quickResHTML() {
  const pa = OB.pa;
  if (pa && pa.mode === 'quick' && pa.status === 'running' && pa.url) return pubAddr(pa.url);
  if (pa && pa.mode === 'quick' && pa.status === 'error' && !OB.paBusy) return `<span class="stline" style="color:var(--red)">${esc(L.tr(pa.hint || L.T('还没连上')))}</span>`;
  return `<span class="stline"><svg class="spin" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>${esc(pa && pa.hint && /cloudflared/.test(pa.hint) ? L.tr(pa.hint) : L.T('正在申请地址…'))}</span><span class="creep"><i></i></span>`;
}
const pubAddr = (url) => {
  const m = /^(https?:\/\/)([^./]+)(.*)$/.exec(url) || ['', '', url, ''];
  return `<span class="addr"><span class="u">${esc(m[1])}<i>${esc(m[2])}</i>${esc(m[3])}</span><button class="btn sm" data-copy2="${esc(url)}"><span class="lb">${L.T('复制')}</span></button></span>`;
};
async function loadPublic() {
  try { OB.pa = await paCall('get'); OB.paErr = ''; } catch (e) { OB.pa = null; OB.paErr = errText(e); }
  if (OB.pa && OB.pa.mode && OB.pa.mode !== 'off' && !OB.pub) { OB.pub = OB.pa.mode; if (OB.pub === 'token' || OB.pub === 'manual') OB.otherOpen = true; }
  if (OB.step === S_PUB && MODE === 'setup') { const cur = $('.st-b', W.stage); if (cur) { cur.innerHTML = pubHTML(); hlAll(cur); } }
  if (MODE === 'access') renderAccess(true);
  if (OB.pa && OB.pa.mode === 'quick' && OB.pa.status === 'starting') waitPublic();
}
function renderPubErr() { const e = $('[data-paerr]', W.stage); if (!e) return; e.textContent = OB.paErr; if (OB.paErr && e.hidden) openH(e); else if (!OB.paErr && !e.hidden) closeH(e); }
async function pickPub(m) {
  if ((m === 'quick' && quickOff()) || (m === 'token' && paLocked())) return;
  OB.pub = m; OB.paErr = ''; renderPubErr();
  $$('.opt', W.stage).forEach((o) => { const on = o.dataset.ob === 'pub:' + m; o.classList.toggle('on', on); o.setAttribute('aria-checked', String(on)); });
  [['[data-tokres]', 'token'], ['[data-manres]', 'manual'], ['[data-pubres]', 'quick']].forEach(([s, k]) => { const r = $(s, W.stage); if (!r) return; if (m === k && r.hidden && k !== 'quick') openH(r); else if (m !== k && !r.hidden) closeH(r); });
  if (m === 'off' && MODE === 'access' && OB.pa && OB.pa.mode !== 'off') return applyPub({ mode: 'off' });
  if (m === 'quick' && !(OB.pa && OB.pa.mode === 'quick' && (OB.pa.status === 'running' || OB.pa.status === 'starting'))) return applyPub({ mode: 'quick' });
  if (m === 'quick') { const r = $('[data-pubres]', W.stage); if (r && r.hidden) { r.innerHTML = quickResHTML(); openH(r); } }
}
async function applyPub(body, btn) {
  OB.paBusy = true; OB.paErr = ''; footFor(OB.step);
  const res = body.mode === 'quick' ? $('[data-pubres]', W.stage) : null;
  if (res) { res.innerHTML = quickResHTML(); if (res.hidden) openH(res); creep(res); }
  if (btn) busyOn(btn);
  try {
    const r = await paCall('set', body);
    OB.pa = r;
    if (body.mode !== 'off') await waitPublic(true);
    if (btn) await busyDone(btn);
  } catch (e) { OB.paErr = errText(e); }
  if (btn) unbusy(btn);
  OB.paBusy = false;
  const ok = OB.pa && OB.pa.mode === body.mode && (body.mode === 'off' || OB.pa.status === 'running');
  if (!ok && !OB.paErr && OB.pa && OB.pa.status === 'error') OB.paErr = L.tr(OB.pa.hint || L.T('还没连上'));
  renderPubErr(); footFor(OB.step);
  if (res && res.isConnected) revealAddr(res);
  if (MODE === 'access') renderAccessAddrs();
}
function creep(res) {
  const cr = res.querySelector('.creep i'); if (!cr) return;
  cr.style.transform = 'scaleX(.96)';
  anim(cr, [{ transform: 'scaleX(0)' }, { transform: 'scaleX(.6)', offset: .3 }, { transform: 'scaleX(.85)', offset: .7 }, { transform: 'scaleX(.96)' }], { dur: 24000, ease: 'cubic-bezier(.2,.3,.2,1)' });
}
function revealAddr(res) {
  const h0 = res.getBoundingClientRect().height;
  res.innerHTML = quickResHTML();
  const u = res.querySelector('.u i');
  if (u) anim(u, [{ opacity: 0, filter: 'blur(4px)', letterSpacing: '.18em' }, { opacity: 1, filter: 'blur(0)', letterSpacing: '0em' }], { dur: 560, ease: EASE.decel });
  growTo(res, h0);
}
// 隧道起来要一阵子（第一次还要下载 cloudflared，几十 MB）：每秒问一次，最多两分钟；连着三次 error 就不干等了
let paWaitSeq = 0;
async function waitPublic(inline) {
  const seq = ++paWaitSeq, until = Date.now() + 120000;
  let errors = 0;
  while (Date.now() < until && seq === paWaitSeq) {
    await new Promise((r) => setTimeout(r, 1000));
    try { OB.pa = await paCall('get'); } catch { continue; }
    const s = OB.pa.status;
    if (!inline) { const res = $('[data-pubres]', W.stage); if (res && s !== 'starting') { revealAddr(res); } }
    if (s === 'running' && (OB.pa.url || OB.pa.mode !== 'quick')) return;
    errors = s === 'error' ? errors + 1 : 0;
    if (errors >= 3) return;
  }
}
async function savePubOther(kind, btn) {
  if (kind === 'token') {
    const tok = ($('[data-tunneltok]', W.stage)?.value || '').trim(), url = ($('[data-tunnelurl]', W.stage)?.value || '').trim();
    if (!tok && !(OB.pa && OB.pa.hasToken)) { OB.paErr = L.T('先粘贴隧道令牌'); renderPubErr(); return; }
    return applyPub({ mode: 'token', ...(tok ? { token: tok } : {}), url }, btn);
  }
  const url = ($('[data-manurl]', W.stage)?.value || '').trim();
  if (!url) { OB.paErr = L.T('先填对外地址'); renderPubErr(); return; }
  return applyPub({ mode: 'manual', url }, btn);
}

/* ── 连上手机：二维码 + 8 位配对码（本机服务端出，壳带令牌去要）；手机兑换了才算连上 ── */
const pair = { gen: 0, tk: null, status: '', info: null, at: 0, redeemedAt: 0, timer: 0, error: '' };
const PAIR_REVOKE_MS = 9.5 * 60 * 1000;
const pairSvgOk = (s) => typeof s === 'string' && /^<svg [^>]*>(<path [^>]*\/>)?<\/svg>$/.test(s);
// 服务端画的是「一行连续深色并成一段」的 path：拆回一格一格的方块，扫码成功时才能从外圈往里一格格收掉
function qrFromServer(svg) {
  if (!pairSvgOk(svg)) return '';
  const vb = /viewBox="0 0 (\d+) (\d+)"/.exec(svg), n = vb ? Number(vb[1]) : 0;
  const d = (/ d="([^"]*)"/.exec(svg) || [])[1] || '';
  let r = '';
  for (const m of d.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) { const x = +m[1], y = +m[2], len = +m[3]; for (let k = 0; k < len; k++) r += `<rect x="${x + k}" y="${y}" width="1.02" height="1.02"/>`; }
  return n ? `<svg viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges" aria-label="${esc(L.T('配对二维码'))}">${r}</svg>` : '';
}
function pairHTML() {
  return `<div class="pair"><div class="qrw" data-qrw><div class="qr dim" data-qr></div></div><div class="info rg" data-pinfo>${pairInfoHTML()}</div></div>`;
}
function pairInfoHTML() {
  const tk = pair.tk, s = pair.status;
  if (s === 'unsupported') return `<div class="lab">${L.T('扫码连接')}</div><div class="s">${L.T('这个版本的服务端还不支持扫码连接：用下面「访问信息」里的访问令牌登录。')}</div>`;
  if (s === 'redeemed') {
    const who = pair.info && pair.info.kind === 'user' ? L.T('以成员身份登录 · 刚刚') : L.T('以管理员身份登录 · 刚刚');
    const canRevoke = pair.info && pair.info.revocable && Date.now() - pair.redeemedAt < PAIR_REVOKE_MS;
    return `<div class="lab">${L.T('已连接')}</div><div class="dev" style="margin-top:8px"><span class="ic">${ico('phone')}</span><span><b>${esc(L.tr((pair.info && pair.info.device) || '') || L.T('未知设备'))}</b><span>${who}</span></span></div>
      <div class="acts"><button class="btn sm" data-ob="again"><span class="lb">${L.T('再连一台')}</span></button>${canRevoke ? `<button class="btn sm ghost" data-ob="revoke"><span class="lb">${L.T('不是你？撤销')}</span></button>` : ''}</div>`;
  }
  const code = tk && s === 'pending' ? (tk.codeText || tk.code || '') : '···· ····';
  let line = '', cls = '';
  if (s === 'loading' || !s) line = L.T('正在出码…');
  else if (s === 'pending') {
    const left = Math.max(0, Math.round((pair.at + (tk.ttl || 180000) - Date.now()) / 1000));
    line = L.T('{t} 后换新码，只能用一次。只给你自己的手机扫。', { t: left >= 60 ? Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0') : String(left) });
  } else if (s === 'revoked') line = L.T('已撤销这次连接');
  else if (s === 'expired') line = L.T('二维码已过期，点「换一个」');
  else if (s === 'error') { line = L.tr(pair.error || '') || L.T('没出成二维码'); cls = 'bad'; }
  let host = '';
  if (tk && s === 'pending' && tk.reachable === false) host = `<div class="s wrn">${L.T('这台服务器只允许本机访问，手机连不上：先打开公网访问，或允许局域网连接，再出码。')}</div>`;
  else if (tk && s === 'pending' && tk.origin) host = `<div class="s">${L.T('手机会连到 {host}', { host: esc(String(tk.origin).replace(/^https?:\/\//, '')) })}</div>`;
  return `<div class="lab">${L.T('配对码')}</div><div class="code num" data-pcode>${esc(code)}</div><div class="s ${cls}" data-pline>${esc(line)}</div>${host}
    <div class="acts"><button class="btn sm" data-ob="newCode"><span class="lb">${L.T('换一个')}</span></button></div>
    ${s === 'pending' ? `<div class="wait"><span class="dots"><i></i><i></i><i></i></span>${L.T('等手机扫码')}</div>` : ''}`;
}
function pairRender(soft) {
  const qr = $('[data-qr]'), info = $('[data-pinfo]');
  if (!qr || !info) return;
  if (pair.status === 'redeemed') return;
  const svg = pair.tk && pair.status === 'pending' ? qrFromServer(pair.tk.svg) : '';
  if (qr.dataset.id !== String(pair.tk && pair.status === 'pending' ? pair.tk.id : '')) {
    qr.dataset.id = pair.tk && pair.status === 'pending' ? pair.tk.id : '';
    qr.innerHTML = svg;
    if (svg) anim(qr.querySelector('svg'), [{ opacity: 0, filter: 'blur(3px)' }, { opacity: 1, filter: 'blur(0)' }], { dur: 360, ease: EASE.decel });
  }
  qr.classList.toggle('dim', pair.status !== 'pending');
  if (soft && pair.status === 'pending') { const pl = $('[data-pline]', info); const tmp = document.createElement('div'); tmp.innerHTML = pairInfoHTML(); const nl = $('[data-pline]', tmp); if (pl && nl) pl.textContent = nl.textContent; return; }
  info.innerHTML = pairInfoHTML();
}
function pairCancelQuiet() { if (pair.tk && pair.status === 'pending') { try { setup.pair({ op: 'cancel', id: pair.tk.id }).catch(() => {}); } catch {} } }
async function pairNew(round = 0) {
  if (typeof setup.pair !== 'function') { pair.status = 'unsupported'; pairRender(); return; }
  const my = ++pair.gen;
  pairCancelQuiet();
  pair.status = 'loading'; pair.info = null;
  pairRender();
  let r;
  try { r = await setup.pair({ op: 'new' }); } catch (e) { r = { error: errText(e) }; }
  if (my !== pair.gen) { if (r && r.id) setup.pair({ op: 'cancel', id: r.id }).catch(() => {}); return; }
  if (!r || !r.id) { pair.status = r && r.unsupported ? 'unsupported' : 'error'; pair.error = (r && r.error) || ''; pairRender(); if (pair.status === 'unsupported') openAccessAdv(); return; }
  pair.tk = r; pair.at = Date.now(); pair.status = 'pending';
  pairRender();
  for (;;) {
    let v;
    try { v = await setup.pair({ op: 'wait', id: r.id, status: 'pending' }); } catch { v = { status: 'pending', retry: true }; }
    if (my !== pair.gen) return;
    if (!v || v.status === 'pending') { if (v && v.retry) await new Promise((res) => setTimeout(res, 2000)); continue; }
    if (v.status === 'redeemed') { pair.status = 'redeemed'; pair.info = v; pair.redeemedAt = Date.now(); onPaired(); return; }
    if (v.status === 'expired' || v.status === 'gone') { if (round + 1 < 6) { pairNew(round + 1); return; } pair.status = 'expired'; pairRender(); return; }
    pair.status = v.status || 'expired'; pairRender(); return;
  }
}
function pairStart() {
  if (!pair.timer) pair.timer = setInterval(() => { if (pair.status === 'pending') pairRender(true); }, 1000);
  if (!['pending', 'loading', 'redeemed'].includes(pair.status)) pairNew(0);
  else pairRender();
}
addEventListener('beforeunload', pairCancelQuiet);
function onPaired() {
  if (MODE === 'access') { const info = $('[data-pinfo]'); if (info) swap(info, pairInfoHTML(), { stagger: 40 }); const qr = $('[data-qr]'); if (qr) collapseQr(qr); return; }
  pairNow();
}
function collapseQr(qr) {
  const rects = $$('rect', qr), vb = qr.querySelector('svg')?.viewBox.baseVal, n = vb ? vb.width : 29, c = n / 2;
  anim(qr, [{ transform: 'scale(1)' }, { transform: 'scale(.955)' }], { dur: 130, ease: EASE.std });      // 蓄力（不定格：下一段在延迟里接住 .955）
  rects.forEach((r) => {
    const x = +r.getAttribute('x') + .5, y = +r.getAttribute('y') + .5, d = Math.min(1, Math.hypot(x - c, y - c) / (c * 1.42));
    r.style.transformOrigin = `${c}px ${c}px`; r.style.opacity = 0;
    anim(r, [{ transform: 'scale(1)', opacity: 1 }, { transform: 'scale(.12)', opacity: 0 }], { dur: 380, delay: 130 + (1 - d) * 200, ease: EASE.accel });
  });
  qr.style.transform = 'scale(.34)'; qr.style.borderRadius = '50%';
  anim(qr, [{ transform: 'scale(.955)', borderRadius: '18px' }, { transform: 'scale(.34)', borderRadius: '50%' }], { dur: SP.move.dur, delay: 440, ease: SP.move.easing });
  qr.parentElement.insertAdjacentHTML('beforeend', `<div class="moon2"><span class="pdev">${ico('phone', 's22')}</span></div>`);
  anim($('.moon2 .pdev', qr.parentElement), [{ opacity: 0, transform: 'scale(.5)' }, { opacity: 1, transform: 'none' }], { dur: SP.pop.dur, delay: 640, ease: SP.pop.easing });
}
// 二维码从外圈往里收成一枚圆片、亮出手机；最后一块石头砌上，倒影从两只桥脚画到底部合上——桥和倒影合成满月
async function pairNow() {
  if (OB.paired) return;
  OB.paired = true;
  if (OB.step !== S_PHONE) return;
  await scene(/* 扫码连上：二维码收成圆片，倒影合成满月 */ async () => {
    const qr = $('[data-qr]', W.stage), info = $('[data-pinfo]', W.stage);
    if (qr) collapseQr(qr);
    setTimeout(() => { if (info && info.isConnected) swap(info, pairInfoHTML(), { stagger: 40 }); }, T(540));
    await sleep(320);
    await laySeg(4, { dur: 440 });
    stepsAway();
    W.refl.forEach((p) => draw(p, { dur: 640, ease: EASE.decel }));
    await sleep(620);
    const g = GEO[curGeo];
    [W.water, ...W.segs, ...W.refl].forEach((p) => { p.style.transformOrigin = `${g.cx}px ${g.wy}px`; anim(p, [{ transform: 'scale(1)' }, { transform: 'scale(1.1)', offset: .35 }, { transform: 'scale(1)' }], { dur: SP.pop.dur + 160, ease: 'cubic-bezier(.3,1.2,.5,1)' }); });
    anim(W.water, [{ strokeOpacity: .32 }, { strokeOpacity: .9, offset: .3 }, { strokeOpacity: .32 }], { dur: 900, ease: EASE.fade });
    footFor(S_PHONE);
  });
}
// 路走完了：步骤名退场，把位置让给满月的倒影
function stepsAway(instant) {
  W.stepsGone = true;
  W.steps.forEach((b, i) => { b.getAnimations().forEach((a) => a.cancel()); b.style.opacity = 0; b.style.pointerEvents = 'none'; if (!instant) anim(b, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(4px)' }], { dur: 200, delay: i * 25, ease: EASE.accel }); });
}
function stepsBack() {
  if (!W.stepsGone) return; W.stepsGone = false;
  W.steps.forEach((b, i) => { b.style.opacity = ''; b.style.pointerEvents = ''; anim(b, [{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'none' }], { dur: 280, delay: 80 + i * 30, ease: EASE.decel }); });
}
function pairedInstant() {
  const qr = $('[data-qr]', W.stage); if (!qr) return;
  stepsAway(true);
  qr.classList.remove('dim'); qr.style.transform = 'scale(.34)'; qr.style.borderRadius = '50%';
  qr.parentElement.insertAdjacentHTML('beforeend', `<div class="moon2"><span class="pdev">${ico('phone', 's22')}</span></div>`);
  $('[data-pinfo]', W.stage).innerHTML = pairInfoHTML();
}
async function pairAgain() {
  OB.paired = false; pair.status = '';
  if (MODE === 'setup') {
    OB.done[4] = false;
    W.segs[4].style.strokeDashoffset = HIDE;
    W.refl.forEach((p) => { p.getAnimations().forEach((a) => a.cancel()); p.style.strokeDashoffset = HIDE; });
    stepsBack(); showStep(S_PHONE, 0);
  } else { renderAccess(true); pairNew(0); }
}
async function pairRevoke(btn) {
  if (!pair.tk) return;
  busyOn(btn);
  try { const r = await setup.pair({ op: 'revoke', id: pair.tk.id }); if (r && r.ok) { pair.status = 'revoked'; pair.info = null; } else { pair.status = 'error'; pair.error = (r && r.error) || ''; } }
  catch (e) { pair.status = 'error'; pair.error = errText(e); }
  pairAgain();
}

/* ── 访问信息：令牌、地址、别的电脑（收在「手机」一步的折叠里；「访问信息」小窗里直接摊开）── */
function accessAdvHTML() {
  return `<div class="adv" data-accadv style="margin-top:20px"><button data-ob="acc">${CHEV}<span>${L.T('访问信息')}</span><span class="v">${L.T('令牌、地址、别的电脑')}</span></button>
    <div class="in" hidden><div><div class="card kv" data-kv></div></div></div></div>`;
}
function kvHTML() {
  const a = OB.access;
  if (!a) return `<div class="frow"><span class="k">${L.T('访问令牌')}</span><span class="v txt">${L.T('本机服务端还没设置好')}</span></div>`;
  const row = (k, v, copy, extra = '') => `<div class="frow"><span class="k">${k}</span><span class="v"${extra}>${esc(v)}</span>${copy ? `<button class="btn sm" data-copy2="${esc(copy)}"><span class="lb">${L.T('复制')}</span></button>` : ''}</div>`;
  const pub = OB.pa && OB.pa.url;
  const lan = a.lan || [];
  const base = ((lan[0] && lan[0].url) || pub || a.local || '').replace(/\/+$/, '');
  return `<div class="frow"><span class="k">${L.T('访问令牌')}</span><span class="v" data-tokv>${OB.tokShown ? esc(a.token) : '••••••••••••••••••••'}</span><button class="btn sm" data-ob="tokShow"><span class="lb">${OB.tokShown ? L.T('隐藏') : L.T('显示')}</span></button><button class="btn sm" data-copy2="${esc(a.token)}"><span class="lb">${L.T('复制')}</span></button></div>
    ${row(L.T('这台电脑'), a.local, a.local)}
    ${lan.map((x) => row(L.T('局域网'), x.url, x.url, ` title="${esc(x.name)}"`)).join('')}
    ${pub ? row(L.T('公网'), pub, pub) : ''}
    ${base ? row(L.T('安卓 App'), base + '/download/android', base + '/download/android') : ''}
    <div class="frow"><span class="k">${L.T('别的电脑')}</span><span class="v txt">${L.T('装桌面客户端，第一次打开选「连接已有的服务器」，用访问令牌登录。')}</span></div>
    ${!a.allowLan ? `<div class="frow"><span class="k"></span><span class="v txt">${L.T('只允许这台电脑连接：手机在同一网络里也打不开。要改，托盘「本机服务端 › 重新配置…」。')}</span></div>` : ''}`;
}
async function loadAccess() {
  try { OB.access = await setup.access(); } catch { OB.access = null; }
  if (!OB.pa && typeof setup.publicAccess === 'function' && OB.runtime === 'ready') { try { OB.pa = await paCall('get'); } catch {} }
  $$('[data-kv]').forEach((k) => { k.innerHTML = kvHTML(); });
}
function openAccessAdv() {
  const box = $('[data-accadv]'); if (!box || box.classList.contains('open')) return;
  box.classList.add('open'); loadAccess(); openH(box.querySelector('.in'));
}

// 进入 bridge：没砌完的石头和倒影一起补上，石头之间的缝合拢、整轮月亮落到中间，线稿换成应用图标
async function enterBridge() {
  if (W.busy) return; W.busy = true;
  await scene(/* 进入 bridge：满月线稿换成应用图标 */ async () => {
    [W.scroll, W.foot, W.tbar].forEach((x) => anim(x, [{ opacity: 1 }, { opacity: 0 }], { dur: 180, ease: EASE.accel, fill: 'forwards' }));
    W.steps.forEach((b) => anim(b, [{ opacity: 1 }, { opacity: 0 }], { dur: 160, ease: EASE.accel, fill: 'forwards' }));
    anim(W.ghost, [{ opacity: 1 }, { opacity: 0 }], { dur: 200, ease: EASE.fade, fill: 'forwards' });
    let wait = 120;
    W.segs.forEach((p, i) => { if (!OB.done[i]) { OB.done[i] = true; draw(p, { dur: 360, delay: 60 + i * 50 }); wait = 460; } });
    if (!OB.paired) { W.refl.forEach((p) => draw(p, { dur: 560, delay: 200, ease: EASE.decel })); wait = 640; }
    await sleep(wait);
    // 月亮落到窗口正中（主进程切页前的「穿月」首帧也是正中的月桥）
    Object.assign(GEO.hero, { cx: innerWidth / 2, wy: innerHeight / 2 });
    setGeo('hero', false);
    await sleep(SP.open.dur * .72);
    placeApp(GEO.hero);
    anim(W.app, [{ opacity: 0, transform: 'scale(.84)' }, { opacity: 1, transform: 'none' }], { dur: SP.pop.dur, ease: SP.pop.easing });
    [W.water, ...W.segs, ...W.refl].forEach((p) => anim(p, [{ opacity: 1 }, { opacity: 0 }], { dur: 220, delay: 40, ease: EASE.fade, fill: 'forwards' }));
    await sleep(760);
  });
  pairCancelQuiet();
  try { await setup.enter(); } catch { W.busy = false; }
}

/* ══ 重新配置（?mode=edit）与访问信息（?mode=access）：同一套积木，月桥只在顶上静静摆满 ══ */
function staticBridge() {
  W.ob.classList.remove('at-hello');
  W.hello.hidden = true; W.scroll.hidden = false; W.lang.hidden = MODE !== 'access';
  W.steps.forEach((b) => { b.style.display = 'none'; });
  OB.done.fill(true);
  setGeo('prog', true);
  W.ghost.style.opacity = 0;
  W.segs.forEach((p) => { p.style.strokeDashoffset = 0; });
}
function renderEdit(instant) {
  W.stage.innerHTML = `<div class="v">
    <div data-bootnote hidden></div>
    <div class="st-h"><h2>${L.T('重新配置本机服务端')}</h2><p>${L.T('改完点「保存并重启服务」；没改的保持原样。分页的登录在 bridge 的设置里管。')}</p></div>
    <div class="form-sec"><h3>${L.T('这台电脑当服务器')}</h3><div class="card">${advRowsHTML()}</div></div>
    <div class="form-sec"><h3>Claude Code</h3><div class="signin" style="margin-top:0"><div class="panel">
      <div class="pd" style="margin-top:0">${esc(claudeNowText())}</div>
      <div class="seg" data-hl data-clhow role="radiogroup" style="margin-top:12px"><button role="radio" class="${OB.claudeHow === 'token' ? 'on' : ''}" aria-checked="${OB.claudeHow === 'token'}" data-ob="clHow:token">${L.T('订阅令牌')}</button><button role="radio" class="${OB.claudeHow === 'apiKey' ? 'on' : ''}" aria-checked="${OB.claudeHow === 'apiKey'}" data-ob="clHow:apiKey">${L.T('API Key')}</button></div>
      <div class="pr2"><input class="fld mono${OB.err.claude ? ' err' : ''}" data-clin placeholder="${OB.claudeHow === 'token' ? 'sk-ant-oat01-…' : 'sk-ant-api03-…'}" spellcheck="false" autocomplete="off" aria-label="${esc(OB.claudeHow === 'token' ? L.T('Claude 订阅令牌') : L.T('Anthropic API Key'))}"></div>
      ${errLine('claude')}
      <div class="acts">${OB.claudeHow === 'token' ? `<span class="cmd">claude setup-token<button data-copy2="claude setup-token" aria-label="${esc(L.T('复制命令'))}">${ico('copy', 's14')}</button></span>` : `<button class="lnk" data-ob="openConsole">${L.T('打开 Anthropic 控制台')}</button>`}<span class="sp"></span></div>
    </div></div></div>
  </div>`;
  if (!instant) [...W.stage.firstElementChild.children].forEach((c, i) => anim(c, [{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { dur: SP.move.dur, delay: 60 + i * 40, ease: SP.move.easing }));
  requestAnimationFrame(() => hlAll(W.stage));
  renderBootNote();
  editFoot();
}
function claudeNowText() {
  const c = OB.server && OB.server.claude;
  if (!c) return L.T('留空就保持现在的 Claude 认证。');
  if (c.apiKeyTail) return L.T('现在用的是 Anthropic API Key（尾号 {tail}）。留空就保持不变。', { tail: c.apiKeyTail });
  if (c.tokens && c.activeHasToken) return L.T('号池里已有 {n} 个订阅令牌，当前用「{label}」。留空就保持不变。', { n: c.tokens, label: c.activeLabel || '—' });
  if (c.login) return L.T('这台电脑登录过 Claude Code，不填也能用（用的就是那个账号）。');
  return L.T('还没配 Claude 认证：填一个订阅令牌或 API Key。');
}
function editFoot() {
  W.back.hidden = false; btnLabel(W.back, L.T('取消'));
  W.alt.hidden = false; btnLabel(W.alt, L.T('访问信息…'));
  btnLabel(W.next, OB.editBusy ? L.T('正在重启…') : L.T('保存并重启服务'));
  W.next.classList.add('pri'); W.next.disabled = Boolean(OB.editBusy);
  W.back.disabled = Boolean(OB.editBusy);
  setText(W.sum, '');
}
async function saveEdit() {
  if (OB.editBusy) return;
  OB.err.claude = '';
  const value = ($('[data-clin]', W.stage)?.value || '').trim().replace(/\s+/g, '');
  const kind = OB.claudeHow;
  const def = (OB.server && OB.server.defaults) || {};
  const changed = Number(OB.port) !== Number(def.port) || OB.lan !== (def.allowLan !== false) || Boolean(value);
  if (!changed) { try { await setup.enter(); } catch {} return; }
  if (value) {
    const shape = kind === 'token' ? (/^sk-ant-api/i.test(value) ? L.T('这是 API Key，不是订阅令牌：切到「API Key」再填。') : !/^sk-ant-oat/i.test(value) ? L.T('这不像订阅令牌：应该以 sk-ant-oat01- 开头（claude setup-token 生成的那一长串）。') : '')
      : (/^sk-ant-oat/i.test(value) ? L.T('这是订阅令牌，不是 API Key：切到「订阅令牌」再填。') : !/^sk-ant-/i.test(value) ? L.T('这不像 Anthropic API Key：应该以 sk-ant-api 开头。') : '');
    if (shape) { OB.err.claude = shape; renderEdit(true); return; }
  }
  if (Number(OB.port) !== Number(def.port)) { await probePort(false); if (OB.portErr) return; }
  OB.editBusy = true; editFoot(); busyOn(W.next);
  if (value) {
    let chk = null;
    try { chk = await setup.checkClaude({ kind, value }); } catch (e) { chk = { verdict: 'unknown', error: errText(e) }; }
    if (chk && chk.verdict === 'invalid') { OB.editBusy = false; unbusy(W.next); OB.err.claude = L.tr(chk.error || L.T('Anthropic 不认这个凭据')); renderEdit(true); return; }
  }
  OB.awaiting = true; OB.runtime = 'starting'; OB.bootErr = '';
  try {
    const r = await setup.init({ port: Number(OB.port), allowLan: OB.lan, claude: { kind, value } });
    if (r && r.cancelled) { OB.editBusy = false; OB.awaiting = false; OB.runtime = 'ready'; unbusy(W.next); editFoot(); return; }
    OB.editWaiting = true;
  } catch (e) {
    OB.editBusy = false; OB.awaiting = false; OB.runtime = 'error'; OB.initFailed = true; OB.bootErr = L.tr(errText(e));
    unbusy(W.next); editFoot(); renderBootNote();
  }
}
function onEditReady() {
  if (MODE === 'access') { if (OB.runtime === 'ready') loadAccess(); return; }
  if (!OB.editWaiting) return;
  if (OB.runtime === 'ready') { OB.editWaiting = false; busyDone(W.next).then(() => setup.enter().catch(() => {})); return; }
  OB.editBusy = false; OB.editWaiting = false; OB.initFailed = false; unbusy(W.next); editFoot(); renderBootNote();
}

function renderAccess(instant) {
  W.stage.innerHTML = `<div class="v">
    <div class="st-h"><h2>${L.T('访问信息')}</h2><p>${L.T('把这些告诉要连过来的手机和电脑。')}</p></div>
    <div class="form-sec"><h3>${L.T('手机扫码连接')}</h3>${pairHTML()}</div>
    <div class="form-sec"><h3>${L.T('出门在外')}</h3>${pubHTML()}</div>
    <div class="form-sec"><h3>${L.T('令牌与地址')}</h3><div class="card kv" data-kv>${kvHTML()}</div></div>
  </div>`;
  if (!instant) [...W.stage.firstElementChild.children].forEach((c, i) => anim(c, [{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { dur: SP.move.dur, delay: 60 + i * 40, ease: SP.move.easing }));
  if (pair.status === 'redeemed') { const qr = $('[data-qr]'); if (qr) { qr.classList.remove('dim'); qr.style.transform = 'scale(.34)'; qr.style.borderRadius = '50%'; qr.parentElement.insertAdjacentHTML('beforeend', `<div class="moon2"><span class="pdev">${ico('phone', 's22')}</span></div>`); } }
  else pairRender();
  requestAnimationFrame(() => hlAll(W.stage));
  W.back.hidden = true;
  W.alt.hidden = false; btnLabel(W.alt, L.T('重新配置…'));
  btnLabel(W.next, L.T('关闭')); W.next.classList.add('pri'); W.next.disabled = false;
}
function renderAccessAddrs() { $$('[data-kv]').forEach((k) => { k.innerHTML = kvHTML(); }); }

/* ══ 点击分发 ══════════════════════════════════════════════════════ */
async function obClick(e) {
  const t = e.target;
  const c2 = t.closest('[data-copy2]');
  if (c2) { e.stopPropagation(); if (c2.matches('.btn')) copyText(c2.dataset.copy2, c2); else { navigator.clipboard?.writeText(c2.dataset.copy2).catch(() => {}); anim(c2, [{ transform: 'scale(.8)' }, { transform: 'none' }], { dur: SP.pop.dur, ease: SP.pop.easing }); } return; }
  const sw = t.closest('[data-obsw]');
  if (sw) {
    const k = sw.dataset.obsw;
    if (k === 'autostart') { OB.autostart = !OB.autostart; OB.autoTouched = true; }
    else { OB.keep = !OB.keep; OB.keepTouched = true; }
    sw.setAttribute('aria-checked', String(k === 'autostart' ? OB.autostart : OB.keep));
    // 服务端已经在（重新配置、或已经起来了）：开关当场生效
    if (OB.booted || MODE === 'edit') {
      if (k === 'autostart') D.autostart?.set?.(OB.autostart)?.catch?.(() => {});
      else D.serverProcess?.setPrefs?.({ keepOnline: OB.keep })?.catch?.(() => {});
    }
    syncAdv(); return;
  }
  const stepb = t.closest('[data-stepi]');
  if (stepb) { const i = +stepb.dataset.stepi; if (stepb.classList.contains('done') && !W.busy) showStep(i, i < OB.step ? -1 : 1); return; }
  const ck = t.closest('[data-ck]');
  if (ck) {
    const p = ck.dataset.ck; OB.sel[p] = !OB.sel[p];
    if (OB.sel[p]) { if (OB.st[p] === 'later') OB.st[p] = 'need'; setActive(p); }
    else { cancelFlow(p); if (OB.active === p) setActive(nextPending(p)); else refreshTile(p); }
    refreshTile(p); return;
  }
  const pt = t.closest('[data-pt]');
  if (pt) { const p = pt.dataset.pt; if (!OB.sel[p]) OB.sel[p] = true; if (OB.st[p] === 'later') { OB.st[p] = 'need'; loadPages(); } setActive(p); return; }
  const opt = t.closest('.opt[data-ob]');
  if (opt && !t.closest('textarea, input, button')) { const m = opt.dataset.ob.split(':')[1]; return pickPub(m); }
  const b = t.closest('[data-ob]'); if (!b || b.disabled) return;
  const [a, arg] = b.dataset.ob.split(':');
  switch (a) {
    case 'local': return goLocal(b);
    case 'remote': return goRemote();
    case 'getInstaller': return openUrl('https://github.com/Wode44398/bridge/releases/latest');
    case 'connBack': { busyOn(b); try { await D.connection.back(); } catch { unbusy(b); } return; }
    case 'joinBack': return renderHello(false);
    case 'joinGo': return joinGo(b);
    case 'next':
      if (MODE === 'edit') return saveEdit();
      if (MODE === 'access') return window.close();
      return obNext();
    case 'back':
      if (MODE === 'edit') { try { await setup.enter(); } catch {} return; }
      return obBack();
    case 'alt':
      if (MODE === 'edit') { try { await setup.open('access'); } catch {} return; }
      if (MODE === 'access') { try { await setup.open('edit'); } catch {} window.close(); return; }
      return;
    case 'bootBack': OB.step = S_PAGES; return obBack();
    case 'bootRetry': { OB.editWaiting = MODE === 'edit'; OB.editBusy = MODE === 'edit'; if (MODE === 'edit') editFoot(); OB.awaiting = true; OB.runtime = 'starting'; OB.bootErr = ''; setBootChip('starting'); renderBootNote(); footFor(OB.step); Promise.resolve(D.runtime?.restart?.()).catch(() => {}); return; }
    case 'bootLog': { const s = await D.runtime?.state?.().catch?.(() => null); if (s && s.logFile) D.app?.showInFolder?.(s.logFile); return; }
    case 'later': {
      const p = OB.active; if (!p || OB.step !== S_PAGES) return;
      cancelFlow(p);
      if (!['inst', 'restart', 'boot', 'ready'].includes(OB.st[p])) OB.st[p] = 'later';
      refreshTile(p); setActive(nextPending(p)); return;
    }
    case 'advPop': return openAdvPop(b);
    case 'other': case 'acc': {
      const box = b.parentElement, inn = box.querySelector('.in'), open = !box.classList.contains('open');
      box.classList.toggle('open', open);
      if (a === 'other') OB.otherOpen = open;
      if (a === 'acc' && open) loadAccess();
      if (open) { openH(inn); requestAnimationFrame(() => hlAll(inn)); setTimeout(() => W.scroll.scrollTo({ top: W.scroll.scrollHeight, behavior: RM ? 'auto' : 'smooth' }), T(140)); } else closeH(inn);
      return;
    }
    case 'lan': { OB.lan = arg === '1'; pick(b.parentElement, b); syncAdv(); probePort(false); return; }
    case 'install': return installPage(arg, b);
    case 'restartNow': return scheduleRestart();
    case 'sign': return signPage(arg, b);
    case 'redo': OB.st[arg] = 'need'; OB.err[arg] = ''; OB.warn[arg] = ''; refreshTile(arg); return refreshPanel(arg);
    case 'useLogin': OB.info.claude = { short: L.T('本机账号'), long: L.T('用这台电脑登录的 Claude Code 账号'), login: true }; setSt('claude', 'ready'); { const nx = nextPending('claude'); if (nx) setActive(nx); else refreshPanel('claude'); } return;
    case 'clHow': OB.claudeHow = arg; OB.err.claude = ''; return MODE === 'edit' ? renderEdit(true) : refreshPanel('claude');
    case 'stHow': OB.studioHow = arg; OB.err.studio = ''; return refreshPanel('studio');
    case 'dm': { OB.dmPick = arg; pick($('[data-dmchips]', W.stage), b); const i = $('[data-dmin]', W.stage); if (i) i.placeholder = L.T('{name} 的 API Key', { name: dmOf(arg).name() }); return; }
    case 'openConsole': return openUrl('https://console.anthropic.com/settings/keys');
    case 'openAiStudio': return openUrl('https://aistudio.google.com/apikey');
    case 'openFlow': { const f = OB.flow[arg]; if (f) openUrl(f.verificationUrl || f.url); return; }
    case 'agyFinish': return agyFinish(b);
    case 'pubSave': return savePubOther(arg, b);
    case 'newCode': return pairNew(0);
    case 'again': return pairAgain();
    case 'revoke': return pairRevoke(b);
    case 'tokShow': OB.tokShown = !OB.tokShown; $$('[data-kv]').forEach((k) => { k.innerHTML = kvHTML(); }); return;
  }
}
function obInput(e) {
  if (e.target.matches('[data-port]')) {
    OB.port = e.target.value.replace(/\D/g, '').slice(0, 5);
    OB.portEdited = true; OB.portNote = '';
    syncAdv();
    clearTimeout(portTimer); portTimer = setTimeout(() => probePort(false), 350);
  }
  if (e.target.matches('.fld.err')) e.target.classList.remove('err');
}
function obChange(e) {
  if (e.target.matches('[data-stfile]') && e.target.files && e.target.files[0]) studioFile(e.target.files[0]);
}

/* ══ 语言切换：就地重画当前这一屏（已填的输入框内容随之清掉的只有登录面板，状态都在 OB 里）══ */
L.onChange(() => {
  renderSteps();
  if (MODE === 'edit') return renderEdit(true);
  if (MODE === 'access') return renderAccess(true);
  if (W.ob.classList.contains('at-hello')) { renderHello(false); return; }
  showStep(OB.step, 0);
  if (OB.booted) setBootChip(); else if (OB.runtime === 'starting') setBootChip('starting');
});

/* ══ 启动 ══════════════════════════════════════════════════════════ */
(async () => {
  mount();
  try { OB.conn = await D.connection.state(); } catch { OB.conn = null; }
  OB.comp = !OB.conn || OB.conn.serverComponent !== false;
  const localOk = !OB.conn || OB.conn.kind === 'managed' || !OB.conn.kind;
  if (localOk && OB.comp) { try { OB.server = await setup.state(); } catch { OB.server = null; } }
  const def = (OB.server && OB.server.defaults) || {};
  OB.port = Number(def.port) || 8787; OB.lan = def.allowLan !== false;
  try { const a = await D.autostart?.state?.(); if (a && a.supported) { OB.autoSupported = true; OB.autostart = Boolean(a.enabled) || Boolean(OB.server && OB.server.autostartDefault); } } catch {}
  try { const pr = await D.serverProcess?.prefs?.(); if (pr && typeof pr.keepOnline === 'boolean') { OB.keepSupported = true; OB.keep = pr.keepOnline; } } catch {}
  D.runtime?.onState?.(onRuntime);
  let rt = null;
  try { rt = await D.runtime?.state?.(); } catch {}
  const demo = window.__mock ? QS.get('demo') : '';
  if (MODE === 'edit' || MODE === 'access') {
    OB.runtime = rt && rt.state === 'ready' ? 'ready' : (rt && rt.state) || 'idle';
    OB.booted = true;
    staticBridge();
    if (MODE === 'edit') renderEdit(false);
    else { W.foot.querySelector('.sum').hidden = true; renderAccess(false); loadAccess(); if (OB.runtime === 'ready') { loadPublic(); pairStart(); } }
    return;
  }
  // 预览：直接摆到某一步
  if (demo === 'pages' || demo === 'pub' || demo === 'phone') {
    OB.booted = true; OB.runtime = 'ready';
    W.ob.classList.remove('at-hello'); W.hello.hidden = true; W.lang.hidden = true;
    const n = demo === 'pub' ? S_PUB : demo === 'phone' ? S_PHONE : S_PAGES;
    for (let i = 0; i <= n; i++) OB.done[i] = true;
    setGeo('prog', true); W.ghost.style.opacity = 1;
    W.segs.forEach((p, i) => { p.style.strokeDashoffset = OB.done[i] ? 0 : HIDE; });
    setBootChip();
    showStep(n, 0);
    serverUp();
    return;
  }
  // 没装服务端组件、或已经连着远端（托盘「换服务器…」）：探端口没意义
  if (localOk && OB.comp && !isInit()) probePort(true);
  renderHello(true);
})();

/* ══ 预览桩：build/serve-desktop.mjs 下没有壳，用假数据把每一步走得通（?demo=hello|pages|pub|phone，?mode=edit|access）══ */
function makeMock() {
  window.__mock = true;
  const fns = new Set(), emit = (s) => fns.forEach((f) => f(s));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let pa = { mode: 'off', status: 'stopped', url: '', port: 8788, available: true, managedBy: null };
  const mods = { codex: { id: 'codex', installed: false, loaded: false, remote: { action: 'install', size: 39845888 } }, agy: { id: 'agy', installed: false, loaded: false, remote: { action: 'install', size: 54525952 } },
    dimensio: { id: 'dimensio', installed: false, loaded: false, remote: { action: 'install', size: 25165824 } }, studio: { id: 'studio', installed: false, loaded: false, remote: { action: 'install', size: 32505856 } } };
  const jobs = {};
  const QR = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 25 25" shape-rendering="crispEdges"><path fill="#000" d="' + Array.from({ length: 25 }, (_, y) => Array.from({ length: 25 }, (_, x) => ((x < 7 && y < 7) || (x > 17 && y < 7) || (x < 7 && y > 17) || ((x * 7 + y * 13) % 5 < 2)) ? `M${x} ${y}h1v1h-1z` : '').join('')).join('') + '"/></svg>';
  const ops = {
    'modules.list': () => ({ modules: Object.values(mods).map((m) => ({ ...m, job: jobs[m.id] || null })) }),
    'modules.install': ({ id }) => { jobs[id] = { phase: 'download', received: 0, total: 100 }; const tick = setInterval(() => { const j = jobs[id]; j.received += 18; if (j.received >= 100) { clearInterval(tick); delete jobs[id]; mods[id].installed = true; mods[id].pending = { action: 'install' }; } }, 500); return { ok: true, started: true }; },
    'claude.accounts': () => ({ accounts: [], apiKeyMode: '' }),
    'claude.add': ({ token }) => (/bad/.test(token) ? { error: 'token 不对' } : { ok: true, id: 'a-1', active: true }),   // i18n-ignore
    'claude.active': () => ({ ok: true }),
    'agents.list': () => ({ agents: [] }),
    'codex.pool': () => ({ accounts: [] }),
    'codex.loginStart': () => ({ flow: { flowId: 'f1', userCode: 'K7QX-29DM', verificationUrl: 'https://auth.openai.com/codex/device', state: 'pending' } }),
    'codex.loginStatus': () => ({ flow: { flowId: 'f1', state: Date.now() % 3 === 0 ? 'done' : 'pending' } }),
    'agy.pool': () => ({ accounts: [] }),
    'agy.oauthStart': () => ({ ok: true, flowId: 'ao-1', mode: 'oauth', url: 'https://accounts.google.com/o/oauth2/auth?demo' }),
    'agy.oauthStatus': () => ({ ok: true, status: 'done', account: { email: 'demo@example.com' } }),
    'hub.get': () => ({ services: [] }),
    'hub.detect': () => ({ ok: true, conn: { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', kind: 'openai' }, models: [{ id: 'deepseek-v4', kind: 'text' }, { id: 'deepseek-v4-pro', kind: 'text' }] }),
    'hub.create': () => ({ ok: true, service: { name: 'DeepSeek' } }),
    'vertex.set': () => ({ ok: true, test: { apiKey: { ok: true } } }),
    'studio.importVertex': () => ({ items: [{ id: 'x', ok: true }] }),
  };
  return {
    connection: { state: async () => ({ kind: '', configured: false, serverComponent: true, initialized: false }), set: async (p) => { await wait(600); return p.kind === 'remote' ? { ok: false, error: '连不上：getaddrinfo ENOTFOUND' } : { ok: true }; }, back: async () => ({ ok: true }) },   // i18n-ignore
    serverSetup: {
      state: async () => ({ initialized: MODE !== 'setup', lan: [{ address: '192.168.1.23', name: 'WLAN' }], defaults: { port: 8787, allowLan: true }, claude: { tokens: 0, login: false }, autostartDefault: true }),
      probePort: async ({ port }) => (Number(port) === 8787 ? { status: 'bridge', suggest: 8788 } : { status: 'free' }),
      checkClaude: async ({ kind, value }) => (kind === 'apiKey' && /bad/.test(value) ? { verdict: 'invalid', error: 'Anthropic 不认这个 API Key（HTTP 401）：检查有没有复制完整、是不是已经删掉了。' } : { verdict: kind === 'token' ? 'unchecked' : 'valid' }),   // i18n-ignore
      init: async (p) => { await wait(500); setTimeout(() => emit({ state: 'starting' }), 50); setTimeout(() => { if (p.port) pa.port = p.port; emit({ state: 'ready' }); }, 2400); return { token: 'DEMO', port: p.port || 8788 }; },
      access: async () => ({ token: 'bk_9f3c2a7e1d4b8a06c5e2', port: 8788, allowLan: true, local: 'http://127.0.0.1:8788/', lan: [{ address: '192.168.1.23', name: 'WLAN', url: 'http://192.168.1.23:8788/' }] }),
      publicAccess: async ({ op, body }) => { if (op === 'set') { await wait(400); pa = { ...pa, mode: body.mode, status: body.mode === 'off' ? 'stopped' : 'starting', url: '' }; if (body.mode === 'quick') setTimeout(() => { pa = { ...pa, status: 'running', url: 'https://calm-river-42.trycloudflare.com' }; }, 2200); else if (body.mode !== 'off') pa.status = 'running'; } return { ...pa }; },
      pair: async ({ op }) => { if (op === 'new') { await wait(300); return { id: 'demo', code: '48271093', codeText: '4827 1093', ttl: 180000, origin: 'http://192.168.1.23:8788', reachable: true, svg: QR }; } if (op === 'wait') { await wait(QS.get('pairAfter') ? Number(QS.get('pairAfter')) : 20000); return QS.get('pairAfter') ? { status: 'redeemed', device: 'Android · The Bridge App', kind: 'admin', revocable: true } : { status: 'pending' }; } return { ok: true }; },
      api: async ({ op, body }) => { await wait(350); const f = ops[op]; if (!f) return { error: 'not allowed' }; return f(body || {}); },
      enter: async () => { location.reload(); },
      open: async () => ({ ok: true }),
    },
    runtime: { state: async () => ({ state: MODE === 'setup' ? 'idle' : 'ready' }), onState: (fn) => { fns.add(fn); return () => fns.delete(fn); }, restart: async () => { setTimeout(() => emit({ state: 'starting' }), 50); setTimeout(() => { Object.values(mods).forEach((m) => { if (m.pending) { m.loaded = true; m.pending = null; } }); emit({ state: 'ready' }); }, 1800); } },
    autostart: { state: async () => ({ supported: true, enabled: false }), set: async (v) => ({ ok: true, enabled: v }) },
    serverProcess: { prefs: async () => ({ keepOnline: true }), setPrefs: async (p) => p },
    app: { openExternal: () => {}, showInFolder: () => {} },
  };
}
