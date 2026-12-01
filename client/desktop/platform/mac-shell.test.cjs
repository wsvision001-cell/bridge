'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const shell = require('./mac-shell.cjs');
const i18n = require('../i18n.cjs');

const CJK = /[一-鿿]/;
function inLang(lang, fn) {
  const prev = i18n.getLang();
  i18n.setLang(lang);
  try { return fn(); } finally { i18n.setLang(prev); }
}
const flatten = (items) => items.flatMap((it) => [it, ...(Array.isArray(it.submenu) ? flatten(it.submenu) : [])]);

test('非 macOS：每个开关都回改造前的值（Windows 路径不变）', () => {
  for (const platform of ['win32', 'linux']) {
    assert.equal(shell.isMac(platform), false);
    assert.equal(shell.appName(platform), 'bridge-client');
    assert.equal(shell.windowsSwitches(platform), true);
    assert.equal(shell.selfUpdates(platform), true);
  }
});

test('macOS：应用名 Bridge、不加 Windows 专用开关、不自更新', () => {
  assert.equal(shell.isMac('darwin'), true);
  assert.equal(shell.appName('darwin'), 'Bridge');
  assert.equal(shell.windowsSwitches('darwin'), false);
  assert.equal(shell.selfUpdates('darwin'), false);
});

test('应用菜单：App / 编辑 / 显示 / 窗口 / 帮助，编辑快捷键全靠 role', () => {
  const menu = shell.appMenuTemplate({ name: 'Bridge', onQuit() {}, onShowLogs() {} });
  assert.deepEqual(menu.map((m) => m.label), ['Bridge', '编辑', '显示', '窗口', '帮助']);
  const app = menu[0].submenu.filter((i) => i.type !== 'separator');
  assert.deepEqual(app.map((i) => i.label), ['关于 Bridge', '服务', '隐藏 Bridge', '隐藏其他', '全部显示', '退出 Bridge']);
  const roles = flatten(menu).map((i) => i.role).filter(Boolean);
  for (const role of ['about', 'services', 'hide', 'hideOthers', 'unhide', 'undo', 'redo', 'cut', 'copy', 'paste', 'pasteAndMatchStyle', 'selectAll', 'togglefullscreen', 'minimize', 'zoom', 'close', 'front', 'window', 'help']) {
    assert.ok(roles.includes(role), role);
  }
  // ⌘R 会把正在跑的页面整页重来、缩放会破坏恒定 zoom 1：都不放
  for (const role of ['reload', 'forceReload', 'zoomIn', 'zoomOut', 'resetZoom', 'toggleDevTools', 'quit']) assert.ok(!roles.includes(role), role);
});

test('应用菜单：退出走调用方的 onQuit（⌘Q），日志项只有给了 onShowLogs 才出现', () => {
  let quits = 0, logs = 0;
  const menu = shell.appMenuTemplate({ name: 'Bridge', onQuit: () => { quits += 1; }, onShowLogs: () => { logs += 1; } });
  const quit = menu[0].submenu.at(-1);
  assert.equal(quit.accelerator, 'Command+Q');
  assert.equal(quit.role, undefined);
  quit.click();
  assert.equal(quits, 1);
  const help = menu.at(-1).submenu;
  assert.equal(help.length, 1);
  help[0].click();
  assert.equal(logs, 1);
  assert.deepEqual(shell.appMenuTemplate({ name: 'Bridge' }).at(-1).submenu, []);
  assert.doesNotThrow(() => shell.appMenuTemplate({ name: 'Bridge' })[0].submenu.at(-1).click());
});

test('应用菜单：给了 onCheckUpdate 才有「检查更新…」，紧跟在「关于」后面', () => {
  const none = shell.appMenuTemplate({ name: 'Bridge' })[0].submenu.filter((i) => i.type !== 'separator').map((i) => i.label);
  assert.ok(!none.includes('检查更新…'));
  let n = 0;
  const menu = shell.appMenuTemplate({ name: 'Bridge', onCheckUpdate: () => { n += 1; } });
  const items = menu[0].submenu.filter((i) => i.type !== 'separator');
  assert.deepEqual(items.slice(0, 2).map((i) => i.label), ['关于 Bridge', '检查更新…']);
  items[1].click();
  assert.equal(n, 1);
  inLang('en', () => assert.equal(shell.appMenuTemplate({ name: 'Bridge', onCheckUpdate() {} })[0].submenu[1].label, 'Check for Updates…'));
});

test('应用菜单：英文下没有一个中文字', () => {
  inLang('en', () => {
    const menu = shell.appMenuTemplate({ name: 'Bridge', onQuit() {}, onShowLogs() {} });
    const labels = flatten(menu).map((i) => i.label).filter(Boolean);
    assert.ok(labels.length > 20);
    for (const label of labels) assert.ok(!CJK.test(label), label);
    assert.equal(menu[0].submenu[0].label, 'About Bridge');
    assert.equal(menu[0].submenu.at(-1).label, 'Quit Bridge');
    assert.deepEqual(menu.map((m) => m.label), ['Bridge', 'Edit', 'View', 'Window', 'Help']);
  });
});

// platform/ 下所有带界面文字的模块（不只 mac-*：window-chrome.cjs 的窗控提示用 tc()，别的模块用 t()）
test('platform/*.cjs 里的 t() / mt() / tc() 字面量全部有英文', () => {
  const missing = [];
  for (const f of fs.readdirSync(__dirname).filter((n) => /\.cjs$/.test(n) && !n.endsWith('.test.cjs'))) {
    const src = fs.readFileSync(path.join(__dirname, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const m of src.matchAll(/\bt\(\s*'((?:\\.|[^'\\])*)'/g)) if (!(m[1] in i18n.EN)) missing.push(`${f}: ${m[1]}`);
    for (const m of src.matchAll(/\btc\(\s*'([^']+)'\s*,\s*'((?:\\.|[^'\\])*)'/g)) {
      if (!(`${m[1]}::${m[2]}` in i18n.EN)) missing.push(`${f}: ${m[1]}::${m[2]}`);
    }
    for (const m of src.matchAll(/\bmt\(\s*'((?:\\.|[^'\\])*)'/g)) {
      // 每个文件的 mt() 绑的语境不同：以它自己的 const MENU 为准
      const ctx = (/\bconst\s+MENU\s*=\s*'([^']+)'/.exec(src) || [])[1] || shell.MENU_CONTEXT;
      if (!(`${ctx}::${m[1]}` in i18n.EN)) missing.push(`${f}: ${ctx}::${m[1]}`);
    }
  }
  assert.deepEqual(missing, []);
});

test('placeUnderMenuBar：卡片顶边贴着菜单栏图标下沿，水平以图标为中心', () => {
  const workArea = { x: 0, y: 25, width: 1440, height: 875 };   // 菜单栏 25pt 高
  const anchor = { x: 1200, y: 0, width: 24, height: 24 };
  const b = shell.placeUnderMenuBar({ anchor, workArea, width: 348, height: 400, pad: 16 });
  assert.equal(b.x + b.width / 2, 1212);
  assert.equal(b.y + 16, 25 + 4);   // 卡片（去掉阴影留白）在工作区上沿下 4pt
  assert.deepEqual([b.width, b.height], [348, 400]);
});

test('placeUnderMenuBar：图标在屏幕最右边时卡片整个夹回屏内', () => {
  const workArea = { x: 0, y: 25, width: 1440, height: 875 };
  const b = shell.placeUnderMenuBar({ anchor: { x: 1420, y: 0, width: 20, height: 24 }, workArea, width: 348, height: 400, pad: 16 });
  assert.equal(b.x + b.width - 16, 1440 - 4);
});

test('placeUnderMenuBar：副屏（坐标偏移）与刘海屏（菜单栏更高）', () => {
  const second = shell.placeUnderMenuBar({ anchor: { x: 2000, y: 0, width: 22, height: 24 }, workArea: { x: 1440, y: 25, width: 1920, height: 1055 }, width: 348, height: 400, pad: 16 });
  assert.equal(second.x + second.width / 2, 2011);
  const notch = shell.placeUnderMenuBar({ anchor: { x: 1200, y: 0, width: 24, height: 37 }, workArea: { x: 0, y: 37, width: 1512, height: 945 }, width: 348, height: 400, pad: 16 });
  assert.equal(notch.y + 16, 37 + 4);
});

test('程序坞角标同 Windows 任务栏叠加图标：提问 → ?（压过一切），在跑 → 数量（9+ 封顶），都没有 → 清掉', () => {
  assert.equal(shell.dockBadge({}), '');
  assert.equal(shell.dockBadge({ askCount: 0, runCount: 4, busy: false }), '');
  assert.equal(shell.dockBadge({ askCount: 3 }), '?');
  assert.equal(shell.dockBadge({ askCount: 250, runCount: 2, busy: true }), '?');
  assert.equal(shell.dockBadge({ busy: true, runCount: 1 }), '1');
  assert.equal(shell.dockBadge({ busy: true, runCount: 9 }), '9');
  assert.equal(shell.dockBadge({ busy: true, runCount: 10 }), '9+');
  assert.equal(shell.dockBadge({ busy: true, runCount: 0 }), '1', '有任务在跑至少显示 1');
});

test('菜单栏图标只有一个变体：不再导出 trayVariant / wantsDock', () => {
  assert.equal(shell.trayVariant, undefined);
  assert.equal(shell.wantsDock, undefined);
});

test('新版提示：中文说清楚手动替换；英文无中文', () => {
  assert.match(shell.manualUpdateText('1.2.3'), /1\.2\.3/);
  assert.match(shell.manualUpdateText('1.2.3'), /请手动替换新版应用/);
  assert.match(shell.manualUpdateText(''), /请手动替换新版应用/);
  assert.match(shell.remoteUpdateRefusal(), /请在这台 Mac 上手动替换新版应用/);
  const n = shell.manualUpdateNotice('1.2.3');
  assert.match(n.title, /1\.2\.3/);
  inLang('en', () => {
    for (const s of [shell.manualUpdateText('1.2.3'), shell.manualUpdateText(''), shell.remoteUpdateRefusal(), shell.manualUpdateNotice('1.2.3').title, shell.manualUpdateNotice('1.2.3').body]) {
      assert.ok(!CJK.test(s), s);
    }
  });
});

test('关于面板：版本取调用方给的号', () => {
  assert.deepEqual(shell.aboutPanel({ name: 'Bridge', version: '1.2.3' }), { applicationName: 'Bridge', applicationVersion: '1.2.3', version: '' });
});

test('应用菜单：多窗口与截图「文件」菜单不绑 accelerator（防抢 CodeMirror ⌘D / ⇧⌘A），窗口列表挂入「窗口」菜单', () => {
  let news = 0, dups = 0, shots = 0, focusWin = 0;
  const menu = shell.appMenuTemplate({
    name: 'Bridge',
    onQuit() {},
    onNewWindow: () => { news += 1; },
    onDuplicateWindow: () => { dups += 1; },
    onScreenshot: () => { shots += 1; },
    canOpenWindow: true,
    windowItems: [{ label: '显示主窗口', click: () => { focusWin += 1; } }],
  });
  assert.deepEqual(menu.map((m) => m.label), ['Bridge', '文件', '编辑', '显示', '窗口', '帮助']);
  const file = menu[1].submenu;
  assert.equal(file[0].label, '新建窗口（⇧⌘D）');
  assert.equal(file[0].accelerator, undefined, 'macOS 不可挂 accelerator，否则会早于 CodeMirror 截走 ⌘D');
  assert.equal(file[0].enabled, true);
  assert.equal(file[1].label, '复制当前窗口（⌘D）');
  assert.equal(file[1].accelerator, undefined);
  assert.equal(file[1].enabled, true);
  assert.equal(file[2].label, '截图（⇧⌘A）');
  assert.equal(file[2].accelerator, undefined, 'macOS 不可挂 accelerator，否则会早于编辑器截走 ⇧⌘A');
  assert.equal(file[2].enabled, true);
  assert.equal(file[4].role, 'close');
  file[0].click();
  file[1].click();
  file[2].click();
  assert.equal(news, 1);
  assert.equal(dups, 1);
  assert.equal(shots, 1);

  const winMenu = menu[4].submenu;
  assert.equal(winMenu.at(-1).label, '显示主窗口');
  winMenu.at(-1).click();
  assert.equal(focusWin, 1);

  const disabled = shell.appMenuTemplate({ name: 'Bridge', onNewWindow() {}, onDuplicateWindow() {}, onScreenshot() {}, canOpenWindow: false });
  assert.equal(disabled[1].submenu[0].enabled, false);
  assert.equal(disabled[1].submenu[1].enabled, false);
  assert.equal(disabled[1].submenu[2].enabled, false);

  inLang('en', () => {
    const enMenu = shell.appMenuTemplate({ name: 'Bridge', onQuit() {}, onNewWindow() {}, onDuplicateWindow() {}, onScreenshot() {} });
    assert.deepEqual(enMenu.map((m) => m.label), ['Bridge', 'File', 'Edit', 'View', 'Window', 'Help']);
    assert.equal(enMenu[1].submenu[2].label, 'Screenshot (⇧⌘A)');
    for (const item of flatten(enMenu)) {
      if (item.label) assert.ok(!CJK.test(item.label), item.label);
    }
  });
});
