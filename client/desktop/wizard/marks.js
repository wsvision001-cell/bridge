'use strict';
/* 引导向导的图标与月桥几何：从 bridge前端设计/setup-settings-demo/marks.js 移植（只留向导用到的几枚）。
   线稿：web/src/lib/settingsIcons.js 的 SI（24 网格、1.6 描边、圆头圆角），不上色块。
   品牌标：只用真标（wizard/marks/ 下是 web/public/assets/icons 的原件），深色界面用浅色版。
   月桥几何照 scripts/brand/mark.cjs：拱是上半圆（左脚 180° 经顶点到右脚 360°），倒影是下半圆、两端离开水面 11°。 */
const SI = {
  localpc: '<rect x="3.5" y="4.5" width="17" height="11.5" rx="2.2"/><path d="M12 16v3.5M8.5 19.5h7"/>',
  connect: '<circle cx="12" cy="12" r="8"/><path d="M4 12h16"/><path d="M12 4c2.3 2.2 3.4 4.9 3.4 8s-1.1 5.8-3.4 8c-2.3-2.2-3.4-4.9-3.4-8s1.1-5.8 3.4-8z"/>',
  phone: '<rect x="6.5" y="3" width="11" height="18" rx="2.8"/><path d="M10.5 18h3"/>',
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2.4"/><path d="M15.5 8.5V6.6a2.1 2.1 0 0 0-2.1-2.1H6.6a2.1 2.1 0 0 0-2.1 2.1v6.8a2.1 2.1 0 0 0 2.1 2.1h1.9"/>',
  external: '<path d="M14 4.5h5.5V10"/><path d="M19.5 4.5 11 13"/><path d="M18 14v4a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 5 18V8a1.5 1.5 0 0 1 1.5-1.5H10"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  back: '<path d="M15 5.5 8.5 12l6.5 6.5"/>',
  server: '<rect x="4" y="4.5" width="16" height="6.5" rx="2"/><rect x="4" y="13" width="16" height="6.5" rx="2"/><path d="M7.6 7.75h.01M7.6 16.25h.01" stroke-width="2.4"/><path d="M11 7.75h5.5M11 16.25h5.5"/>',
  update: '<path d="M12 4.5v9.5M8 10.5l4 4 4-4"/><path d="M4.5 15.5v1.5a2.5 2.5 0 0 0 2.5 2.5h10a2.5 2.5 0 0 0 2.5-2.5v-1.5"/>',
  alert: '<circle cx="12" cy="12" r="8"/><path d="M12 7.6v5"/><path d="M12 16.1h.01" stroke-width="2.3"/>',
};
const ico = (name, cls = '') => `<svg class="ico ${cls}" viewBox="0 0 24 24" aria-hidden="true">${SI[name] || ''}</svg>`;

const PAGE_IDS = ['claude', 'codex', 'agy', 'dimensio', 'studio'];
const PAGE_NAME = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity', dimensio: 'dimensio', studio: 'Media Studio' };
const MARK = {
  claude: () => 'wizard/marks/mark-claude.svg',
  codex: (d) => `wizard/marks/mark-codex-${d ? 'light' : 'dark'}.svg`,
  agy: () => 'wizard/marks/mark-agy.svg',
  dimensio: (d) => `wizard/marks/mark-dimensio-${d ? 'light' : 'dark'}.svg`,
  studio: (d) => `wizard/marks/mark-studio-${d ? 'light' : 'dark'}.svg`,
};
const isDarkUi = () => document.documentElement.dataset.theme === 'dark';
const mark = (id, cls = '') => `<img class="mk ${cls}" data-mark-id="${id}" src="${MARK[id](isDarkUi())}" alt="" draggable="false">`;
function refreshMarks(rootEl = document) {
  const d = isDarkUi();
  for (const im of rootEl.querySelectorAll('img[data-mark-id]')) { const s = MARK[im.dataset.markId](d); if (im.getAttribute('src') !== s) im.setAttribute('src', s); }
}

const f3 = (n) => +n.toFixed(2);
function pt(cx, cy, r, deg) { const a = deg * Math.PI / 180; return [f3(cx + r * Math.cos(a)), f3(cy + r * Math.sin(a))]; }
// 一段弧（角度按 SVG：0° 在右、顺时针为正；上半拱是 180→360）
function arcD(cx, cy, r, a0, a1) { const [x0, y0] = pt(cx, cy, r, a0), [x1, y1] = pt(cx, cy, r, a1); const large = Math.abs(a1 - a0) > 180 ? 1 : 0; return `M${x0} ${y0}A${f3(r)} ${f3(r)} 0 ${large} ${a1 > a0 ? 1 : 0} ${x1} ${y1}`; }
// 五段拱石：每段 36°，相邻两段之间留一道缝（gap 度）。gap=0 时首尾相接，读成一整笔。
function archSegs(cx, cy, r, gap = 0) {
  const out = [];
  for (let i = 0; i < 5; i++) { const a0 = 180 + i * 36 + (i ? gap / 2 : 0), a1 = 180 + (i + 1) * 36 - (i < 4 ? gap / 2 : 0); out.push(arcD(cx, cy, r, a0, a1)); }
  return out;
}
// 倒影：分左右两半，从两端往底部中间画，最后在最低处合上
function reflHalves(cx, cy, r, gapDeg = 11) {
  return [arcD(cx, cy, r, 180 - gapDeg, 90), arcD(cx, cy, r, gapDeg, 90)];
}
