'use strict';
/* 引导向导的运动小工具：从 bridge前端设计/setup-settings-demo/motion.js 移植。
   时长、缓动、弹簧与 web/src/lib/motion.js 同一套数值（DUR / EASE / SPRING / NAV_SPRING）。
   与 demo 的差别：没有逐帧录制（Take），scene 只是给一段动作起个名字；页面不缩放，坐标就是窗口像素。
   ?slow=4 慢放（验收用）；系统开了「减少动态」或 ?still=1 时一律直接落定。
   规矩：WAAPI 分段动作不用 fill:'forwards'（会压住后面写的内联样式）——终值先写进内联样式，动画只用 backwards 补起点。
   只有「演完就要拆掉 / 藏起来」的元素才用 forwards，并在 finished 里把动画 cancel 掉。 */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const root = document.documentElement;
const QS = new URLSearchParams(location.search);
let RM = matchMedia('(prefers-reduced-motion: reduce)').matches || Boolean(QS.get('still'));
matchMedia('(prefers-reduced-motion: reduce)').addEventListener?.('change', (e) => { RM = e.matches || Boolean(QS.get('still')); root.classList.toggle('rm', RM); });
const K = Math.max(1, Math.min(10, Number(QS.get('slow')) || 1));       // 慢放倍数
root.style.setProperty('--k', String(K));
root.classList.toggle('rm', RM);
const T = (ms) => (RM ? 0 : ms * K);
const sleep = (ms) => new Promise((r) => setTimeout(r, RM ? Math.min(ms, 30) : ms * K));
const EASE = { std: 'cubic-bezier(.2,0,0,1)', decel: 'cubic-bezier(.05,.7,.1,1)', accel: 'cubic-bezier(.3,0,.8,.15)', out: 'cubic-bezier(0,0,0,1)', fade: 'cubic-bezier(.4,0,.6,1)', settle: 'cubic-bezier(.34,1.26,.5,1)' };
const DUR = { tap: 90, micro: 140, quick: 200, base: 280, page: 420, hero: 560 };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// 弹簧 → linear()：离线积分一次，采样成 CSS 缓动（同 motion.js 的 springCurve）
function springCurve(stiffness, damping, fallback = 'cubic-bezier(.2,.9,.1,1)') {
  const h = 1 / 1200; let x = 0, v = 0, t = 0, last = 0; const pts = [0];
  while (t < 3) {
    v += (-stiffness * (x - 1) - damping * v) * h; x += v * h; t += h;
    if (t - last >= 1 / 120) { pts.push(x); last = t; }
    if (Math.abs(x - 1) < .002 && Math.abs(v) < .02) break;
  }
  pts.push(1);
  const ok = CSS.supports('transition-timing-function', 'linear(0, 1)');
  return { easing: ok ? `linear(${pts.map((p) => +p.toFixed(4)).join(',')})` : fallback, dur: Math.round(t * 1000) };
}
const SP = {
  move: springCurve(260, 28),                                    // 内容与高度：几乎不过冲
  pop: springCurve(520, 26, 'cubic-bezier(.34,1.26,.5,1)'),      // 小元件松手：明显但克制的回弹
  crisp: springCurve(420, 40),                                   // 浮层归位
  open: springCurve(230, 26),                                    // NAV_SPRING.open：推入下一页
  close: springCurve(280, 29),                                   // NAV_SPRING.close：退回上一页
  settle: springCurve(180, 22),                                  // NAV_SPRING.settle：大件慢慢落定
};
root.style.setProperty('--sp', SP.move.easing); root.style.setProperty('--sp-d', SP.move.dur + 'ms');
root.style.setProperty('--pop', SP.pop.easing); root.style.setProperty('--pop-d', SP.pop.dur + 'ms');

// 一段有名字的动作（名字只为读代码时一眼看出这段在演什么）
async function scene(fn) { return fn(); }

function anim(el, kf, o = {}) {
  if (!el || !el.animate) return { finished: Promise.resolve(), cancel() {}, pause() {} };
  const a = el.animate(kf, { duration: T(o.dur ?? 200), delay: T(o.delay ?? 0), easing: o.ease || EASE.decel, fill: o.fill || 'backwards', iterations: o.iter || 1, composite: o.comp || 'replace' });
  if (o.id) a.id = o.id;
  a.finished.catch(() => {});
  return a;
}
// 画一笔：路径按长度从 0 画到 1（pathLength=1）。虚线是「1 段实 + 2 段空」，藏起来时偏移 1.05——
// 让实段整个落在路径起点之前，圆头线帽不会在起点留下一个点。
const HIDE = 1.05;
function draw(path, o = {}) {
  path.style.strokeDasharray = '1 2';
  path.style.strokeDashoffset = o.to ?? 0;
  return anim(path, [{ strokeDashoffset: o.from ?? HIDE }, { strokeDashoffset: o.to ?? 0 }], { dur: o.dur ?? 600, delay: o.delay, ease: o.ease || 'cubic-bezier(.55,.06,.25,1)', fill: 'backwards' });
}
const easeIO = (u) => (u < .5 ? 4 * u ** 3 : 1 - (-2 * u + 2) ** 3 / 2);
// 一支笔沿一串路径匀着画：整段用同一条缓动，每段按自己在全长里的位置取那一截（几段首尾相接时读成一笔）
function penKeyframes(i, n, N = 32, ease = easeIO) {
  const kf = [];
  for (let k = 0; k <= N; k++) {
    const u = k / N, local = clamp((ease(u) - i / n) * n, 0, 1);
    kf.push({ offset: u, strokeDashoffset: local <= 0 ? HIDE : 1 - local });
  }
  return kf;
}

// 元素相对 host 的位置（页面不缩放，直接用 CSS 像素）
function localRect(el, host) {
  const r = el.getBoundingClientRect(), R = host.getBoundingClientRect();
  return { x: r.left - R.left, y: r.top - R.top, w: r.width, h: r.height };
}

// 高度跟着内容走：从「现在看到的高度」弹到新高度，所以中途再换也接得上
function growTo(el, h0) {
  const h1 = el.getBoundingClientRect().height;
  if (RM || Math.abs(h1 - h0) < .5) return;
  el.style.overflow = 'clip';
  el.getAnimations().forEach((a) => a.id === 'h' && a.cancel());
  const a = anim(el, { height: [h0 + 'px', h1 + 'px'] }, { dur: SP.move.dur, ease: SP.move.easing, id: 'h' });
  a.finished.then(() => { el.style.overflow = ''; }, () => {});
}
// 换内容：旧的留一层残影快速退场，新的错开进场，容器高度弹过去
function swap(region, markup, o = {}) {
  if (!region) return null;
  const h0 = region.getBoundingClientRect().height;
  region.getAnimations().forEach((a) => a.id === 'h' && a.cancel());
  $$(':scope > .leaving', region).forEach((g) => g.remove());
  const old = region.firstElementChild;
  region.innerHTML = `<div class="v ${o.cls || ''}">${markup}</div>`;
  const cur = region.firstElementChild;
  const dx = o.dx || 0;
  if (old && !o.instant && !RM) {
    const ghost = document.createElement('div');
    ghost.className = 'leaving'; ghost.inert = true; ghost.style.height = h0 + 'px'; ghost.append(old);
    ghost.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
    region.prepend(ghost);
    anim(ghost, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: `translate(${-dx * .6}px, ${dx ? 0 : -4}px)` }], { dur: 130, ease: EASE.accel, fill: 'forwards' })
      .finished.then(() => ghost.remove(), () => {});
  }
  o.mount?.(cur);
  if (!o.instant) {
    [...cur.children].forEach((c, i) => anim(c, [{ opacity: 0, transform: `translate(${dx}px, ${dx ? 0 : 8}px)` }, { opacity: 1, transform: 'none' }], { dur: SP.move.dur, delay: 60 + i * (o.stagger ?? 40), ease: SP.move.easing }));
    if (o.grow !== false) growTo(region, h0);
  }
  return cur;
}
// 一行字换成另一行：旧的往上退，新的从下面接上，宽度弹过去
function setText(el, text, o = {}) {
  if (!el) return;
  text = String(text ?? '');
  const cur = el.dataset.t ?? el.textContent;
  if (cur === text) return;
  el.dataset.t = text;
  if (RM || o.instant || !el.isConnected || !el.offsetParent) { el.textContent = text; return; }
  const w0 = el.getBoundingClientRect().width;
  el.getAnimations().forEach((a) => a.cancel());
  const a = document.createElement('span'), b = document.createElement('span');
  a.className = 'tx-old'; a.textContent = cur; b.className = 'tx-new'; b.textContent = text;
  el.classList.add('tx');
  el.replaceChildren(b, a);
  const w1 = el.getBoundingClientRect().width;
  anim(a, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-5px)' }], { dur: 120, ease: EASE.accel, fill: 'forwards' });
  anim(b, [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { dur: 260, delay: 60, ease: EASE.decel });
  if (Math.abs(w1 - w0) > 1 && !o.noWidth) anim(el, { width: [w0 + 'px', w1 + 'px'] }, { dur: SP.move.dur, ease: SP.move.easing });
  clearTimeout(el._tt);
  el._tt = setTimeout(() => { if (el.dataset.t === text) { el.textContent = text; el.classList.remove('tx'); } }, T(380) + 30);
}
// 数字变动：只有变了的那几位在滚
function setNum(el, str, o = {}) {
  if (!el) return;
  str = String(str);
  const old = el.dataset.v ?? el.textContent;
  if (old === str) return;
  el.dataset.v = str;
  if (RM || o.instant || !el.isConnected || !el.offsetParent) { el.textContent = str; return; }
  const up = o.dir ?? 1;
  el.textContent = '';
  [...str].forEach((ch, i) => {
    const s = document.createElement('span'); s.className = 'nc'; s.textContent = ch; el.append(s);
    const j = old.length - (str.length - i), was = j >= 0 ? old[j] : '';
    if (was === ch) return;
    anim(s, [{ transform: `translateY(${up * .5}em)`, opacity: 0, filter: 'blur(2px)' }, { transform: 'none', opacity: 1, filter: 'blur(0)' }], { dur: SP.move.dur, delay: i * 18, ease: SP.move.easing });
    if (!was) return;
    const g = document.createElement('span'); g.className = 'nc-old'; g.textContent = was; s.append(g);
    anim(g, [{ transform: 'none', opacity: 1 }, { transform: `translateY(${-up * .5}em)`, opacity: 0, filter: 'blur(2px)' }], { dur: 180, delay: i * 18, ease: EASE.accel, fill: 'both' }).finished.then(() => g.remove(), () => {});
  });
}
// 选中底：一块底在选项之间滑过去，而不是这边灭、那边亮
function hl(group, instant) {
  if (!group) return;
  let i = group.querySelector(':scope > .hl');
  if (!i) { i = document.createElement('i'); i.className = 'hl'; i.setAttribute('aria-hidden', 'true'); group.prepend(i); instant = true; }
  const on = group.querySelector(':scope > .on');
  if (!on) { i.style.opacity = 0; return; }
  const jump = instant || i.style.opacity === '0' || RM;
  if (jump) i.style.transition = 'none';
  i.style.setProperty('--x', on.offsetLeft + 'px'); i.style.setProperty('--y', on.offsetTop + 'px');
  i.style.setProperty('--w', on.offsetWidth + 'px'); i.style.setProperty('--h', on.offsetHeight + 'px');
  i.style.opacity = 1;
  if (jump) { i.getBoundingClientRect(); i.style.transition = ''; }
}
function hlAll(el) { $$('[data-hl]', el).forEach((g) => hl(g, true)); }
function pick(group, el, instant) {
  if (!group) return;
  $$(':scope > .on', group).forEach((b) => { b.classList.remove('on'); b.setAttribute('aria-checked', 'false'); });
  if (el) { el.classList.add('on'); el.setAttribute('aria-checked', 'true'); }
  hl(group, instant);
}
// 按钮进入「忙」：字退下、原地转圈；ok 时就地画勾。宽度不变。真实操作的长短由调用方 await 决定。
function busyOn(btn) {
  if (!btn) return;
  if (!btn.querySelector(':scope > .lb')) { const lb = document.createElement('span'); lb.className = 'lb'; lb.append(...btn.childNodes); btn.append(lb); }
  if (!btn.querySelector(':scope > .bz')) btn.insertAdjacentHTML('beforeend', '<svg class="bz" viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="7"/><path d="M5.2 9.4l2.6 2.6 5-5.4"/></svg>');
  btn.style.width = btn.offsetWidth + 'px';
  btn.getBoundingClientRect();
  btn.classList.add('busy'); btn.setAttribute('aria-busy', 'true');
}
async function busyDone(btn) { if (!btn) return; btn.classList.add('done'); await sleep(460); }
function unbusy(btn) { if (btn) { btn.classList.remove('busy', 'done'); btn.removeAttribute('aria-busy'); btn.style.width = ''; } }
function btnLabel(btn, text) { if (!btn) return; const lb = btn.querySelector(':scope > .lb'); setText(lb || btn, text); }

// 一块展开 / 收起：高度从当前值弹过去，内容晚一点淡入，收起时先淡出
function openH(el) {
  if (!el) return;
  el.hidden = false;
  const h = el.scrollHeight;
  el.style.overflow = 'clip';
  el.getAnimations().forEach((a) => a.cancel());
  if (RM) { el.style.overflow = ''; return; }
  anim(el, [{ height: '0px', opacity: 0 }, { height: h + 'px', opacity: 1 }], { dur: SP.move.dur, ease: SP.move.easing, fill: 'backwards' }).finished.then(() => { el.style.overflow = ''; }, () => {});
  [...el.children].forEach((c, i) => anim(c, [{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'none' }], { dur: 260, delay: 70 + i * 30, ease: EASE.decel }));
}
function closeH(el) {
  if (!el || el.hidden) return Promise.resolve();
  const h = el.getBoundingClientRect().height;
  el.style.overflow = 'clip';
  el.getAnimations().forEach((a) => a.cancel());
  if (RM) { el.hidden = true; el.style.overflow = ''; return Promise.resolve(); }
  return anim(el, [{ height: h + 'px', opacity: 1 }, { height: '0px', opacity: 0 }], { dur: 220, ease: EASE.std, fill: 'forwards' }).finished.then(() => {
    el.hidden = true; el.getAnimations().forEach((a) => a.cancel()); el.style.overflow = '';
  }, () => {});
}

const CHEV = '<svg class="chev" viewBox="0 0 8 13" aria-hidden="true"><path d="M1.5 1.5l5 5-5 5"/></svg>';
