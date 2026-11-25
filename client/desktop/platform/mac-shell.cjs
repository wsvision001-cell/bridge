'use strict';

// macOS 的壳层约定（应用名、菜单、窗口、菜单栏面板、程序坞、新版提示）：纯逻辑，不 require electron，平台一律当参数传，
// 单测在 Windows 上就能验 macOS 的语义。真正碰 Electron 对象的粘合在 mac-app.cjs。
//
// 每个函数在非 macOS 上都回「和以前一样」的值（appName 回 bridge-client、allowWco 回 true……），
// 调用点因此不需要再分平台，Windows 的路径一处不变。

const i18n = require('../i18n.cjs');

const isMac = (platform = process.platform) => platform === 'darwin';

// 应用名：macOS 的菜单栏第一项、「关于」「隐藏」「退出」、程序坞提示都直接显示它，bridge-client 这种包名不像一个 Mac 应用。
// userData 由 main 显式钉在 CLIENT_HOME/native-profile，不随名字走——改名不搬任何数据目录。
const appName = (platform = process.platform) => (isMac(platform) ? 'Bridge' : 'bridge-client');

// Windows Controls Overlay 是 Windows 独有：macOS 上主窗口与分页窗口一律用系统标准标题栏，
// 服务端页面按「有系统边框」排版（前端 feature-detect 自动回落），红绿灯不会压住页面左上角的内容。
const allowWco = (platform = process.platform) => !isMac(platform);

// 两个 Chromium 开关只对 Windows 有意义（Windows 原生遮挡计算、DirectComposition 视频叠加层），macOS 上不追加。
const windowsSwitches = (platform = process.platform) => !isMac(platform);

const MENU = 'mac-menu';
const mt = (zh, p) => i18n.tc(MENU, zh, p);

/**
 * macOS 应用菜单模板（纯数据，交给 Menu.buildFromTemplate）。没有应用菜单时 ⌘C / ⌘V / ⌘Z 这些编辑快捷键在页面里一个都不灵，
 * 所以哪怕界面全在网页里也要有一份完整的：App / 编辑 / 显示 / 窗口 / 帮助。
 * 「退出」不用 role:'quit'，走调用方的 onQuit（main 的 requestQuit），与托盘「退出」同一条路。
 * 不放「重新载入」和缩放：主窗口恒定 zoom 1，误按 ⌘R 会把正在跑的页面整页重来。
 */
function appMenuTemplate({ name = appName('darwin'), onQuit, onShowLogs } = {}) {
  const help = [];
  if (typeof onShowLogs === 'function') help.push({ label: mt('在访达中显示日志'), click: () => onShowLogs() });
  return [
    {
      label: name,
      submenu: [
        { role: 'about', label: mt('关于 {name}', { name }) },
        { type: 'separator' },
        { role: 'services', label: mt('服务') },
        { type: 'separator' },
        { role: 'hide', label: mt('隐藏 {name}', { name }) },
        { role: 'hideOthers', label: mt('隐藏其他') },
        { role: 'unhide', label: mt('全部显示') },
        { type: 'separator' },
        { label: mt('退出 {name}', { name }), accelerator: 'Command+Q', click: () => { if (typeof onQuit === 'function') onQuit(); } },
      ],
    },
    {
      label: mt('编辑'),
      submenu: [
        { role: 'undo', label: mt('撤销') },
        { role: 'redo', label: mt('重做') },
        { type: 'separator' },
        { role: 'cut', label: mt('剪切') },
        { role: 'copy', label: mt('拷贝') },
        { role: 'paste', label: mt('粘贴') },
        { role: 'pasteAndMatchStyle', label: mt('粘贴并匹配样式') },
        { role: 'delete', label: mt('删除') },
        { role: 'selectAll', label: mt('全选') },
      ],
    },
    {
      label: mt('显示'),
      submenu: [
        { role: 'togglefullscreen', label: mt('切换全屏幕') },
      ],
    },
    {
      label: mt('窗口'),
      role: 'window',
      submenu: [
        { role: 'minimize', label: mt('最小化') },
        { role: 'zoom', label: mt('缩放') },
        { type: 'separator' },
        { role: 'close', label: mt('关闭窗口') },
        { type: 'separator' },
        { role: 'front', label: mt('前置全部窗口') },
      ],
    },
    { label: mt('帮助'), role: 'help', submenu: help },
  ];
}

/** 「关于 Bridge」面板：版本取 version.json（与托盘、设置页同一个号），不取 package.json。 */
const aboutPanel = ({ name = appName('darwin'), version = '' } = {}) => ({
  applicationName: name,
  applicationVersion: String(version || ''),
  version: '',
});

/**
 * 菜单栏面板（含阴影留白的窗口）放在哪：卡片顶边贴着菜单栏下沿，水平以状态栏图标为中心，再整体夹进这块屏的工作区。
 * macOS 的工作区已经扣掉了菜单栏，所以图标下沿和工作区上沿取靠下的那个；刘海屏的菜单栏更高，同样成立。
 */
function placeUnderMenuBar({ anchor, workArea, width, height, pad = 0, gap = 4 }) {
  const wa = workArea;
  const right = wa.x + wa.width, bottom = wa.y + wa.height;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const top = Math.max(anchor.y + anchor.height, wa.y);
  let x = Math.round(anchor.x + anchor.width / 2 - width / 2);
  let y = Math.round(top + gap - pad);
  // 夹的是卡片（去掉阴影留白）：留白本来就透明，伸出工作区一点没关系。
  x = clamp(x, wa.x + gap - pad, right - width - gap + pad);
  y = clamp(y, wa.y + gap - pad, bottom - height - gap + pad);
  return { x, y, width, height };
}

/**
 * 程序坞要不要露面：菜单栏常驻的工具类应用（窗口关了还在后台干活）只在有窗口可看时出现在程序坞和 ⌘Tab 里，
 * 窗口都收起来就只留菜单栏图标——否则程序坞里挂着一个点了也只是「把窗口叫回来」的图标，⌘Tab 里多一个没有窗口的应用。
 * 最小化到程序坞的窗口也算「有窗口」：此时藏程序坞，那扇窗口就再也点不回来了。
 * 不算数的：不可聚焦的（屏幕外渲染宿主、状态胶囊）、置顶的浮层（菜单栏面板、快捷输入）。
 */
function wantsDock(windows = []) {
  return windows.some((w) => w && (w.visible || w.minimized) && w.focusable !== false && !w.alwaysOnTop);
}

/** 程序坞角标：只数等你回答的提问（Mac 的角标是「要你处理的事」，在跑的任务不算）。 */
const dockBadge = ({ askCount = 0 } = {}) => (askCount > 0 ? String(Math.min(askCount, 99)) : '');

/** 菜单栏图标用哪一枚：有提问等你回答时带一颗小点（程序坞可能藏着，这是窗口都关着时唯一的提示）。 */
const trayVariant = ({ askCount = 0 } = {}) => (askCount > 0 ? 'attention' : 'normal');

// —— 新版提示 ——
// macOS 版自签、不公证，没有自动下载与安装：检查照常（告诉人有新版），下载 / 安装 / 远程更新一律回「请手动替换新版应用」。
// 绝不下 Windows 的安装包、不碰 tar.exe 与 PowerShell。
const selfUpdates = (platform = process.platform) => !isMac(platform);

const manualUpdateText = (version) => (version
  ? i18n.t('Bridge {version} 现已推出。这台 Mac 不能自动更新，请手动替换新版应用：把新版 Bridge 拖到“应用程序”文件夹，替换旧版即可。', { version })
  : i18n.t('这台 Mac 不能自动更新，请手动替换新版应用：把新版 Bridge 拖到“应用程序”文件夹，替换旧版即可。'));

const manualUpdateNotice = (version) => ({
  title: i18n.t('Bridge {version} 现已推出', { version }),
  body: i18n.t('请手动替换新版应用：把新版 Bridge 拖到“应用程序”文件夹，替换旧版即可。'),
});

const remoteUpdateRefusal = () => i18n.t('这台 Mac 不支持远程更新，请在这台 Mac 上手动替换新版应用。');

module.exports = {
  isMac,
  appName,
  allowWco,
  windowsSwitches,
  appMenuTemplate,
  aboutPanel,
  placeUnderMenuBar,
  wantsDock,
  dockBadge,
  trayVariant,
  selfUpdates,
  manualUpdateText,
  manualUpdateNotice,
  remoteUpdateRefusal,
  MENU_CONTEXT: MENU,
};
