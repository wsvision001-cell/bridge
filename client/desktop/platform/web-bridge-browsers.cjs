'use strict';

// 「把 Web Bridge 装到浏览器」：本机上哪些 Chromium 系浏览器能装、怎么把它拉起来、引导文案里的快捷键怎么写。
// 纯逻辑，不 require electron，平台与文件系统都当参数传。
//
// 能列进来的只有 Web Bridge 扩展（MV3，开发者模式「加载解压缩的扩展」）确实装得上的：
// Chrome、Edge、Brave、Chromium（web-bridge.mjs 的 KIND_LABEL 也认这几个）。Safari 不是 Chromium，装不了，不做；
// Arc 的扩展页与开发者模式入口和上面几家不同、没法在这里确认，也不列。

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { t } = require('../i18n.cjs');

// macOS：.app 在 /Applications 或 ~/Applications 下；page 是扩展页地址，devMode 是「开发者模式」开关的位置
const MAC_BROWSERS = [
  { name: 'Edge', app: 'Microsoft Edge.app', page: 'edge://extensions', devMode: () => t('左侧栏底部') },
  { name: 'Chrome', app: 'Google Chrome.app', page: 'chrome://extensions', devMode: () => t('右上角') },
  { name: 'Brave', app: 'Brave Browser.app', page: 'brave://extensions', devMode: () => t('右上角') },
  { name: 'Chromium', app: 'Chromium.app', page: 'chrome://extensions', devMode: () => t('右上角') },
];

/** 本机装了的、能装 Web Bridge 的浏览器：[{ name, exe, args, page, devMode }]。exe + args 就是把它拉起来的命令。 */
function installedBrowsers({ platform = process.platform, env = process.env, exists = fs.existsSync, homedir = os.homedir() } = {}) {
  if (platform === 'darwin') {
    const roots = ['/Applications', path.join(homedir, 'Applications')];
    const out = [];
    for (const b of MAC_BROWSERS) {
      const app = roots.map((root) => path.join(root, b.app)).find((f) => exists(f));
      // 用 open -a 拉起：走 LaunchServices，浏览器已经开着时只是切到前台，不会再起一个实例
      if (app) out.push({ name: b.name, exe: '/usr/bin/open', args: ['-a', app], page: b.page, devMode: b.devMode() });
    }
    return out;
  }
  const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean);
  const find = (rel) => roots.map((root) => path.join(root, rel)).find((f) => exists(f)) || '';
  return [
    { name: 'Edge', exe: find('Microsoft\\Edge\\Application\\msedge.exe'), args: [], page: 'edge://extensions', devMode: t('左侧栏底部') },
    { name: 'Chrome', exe: find('Google\\Chrome\\Application\\chrome.exe'), args: [], page: 'chrome://extensions', devMode: t('右上角') },
  ].filter((b) => b.exe);
}

/** 引导对话框里「点按钮后会发生什么 + 第 1 步」两行：文件管理器与粘贴快捷键的叫法随平台。 */
function guideSteps(platform = process.platform) {
  if (platform === 'darwin') {
    return [
      t('点下面的按钮后，客户端会打开浏览器、复制好扩展页地址，并在 Finder 里选中扩展文件夹。接着：'),
      t('1. 在浏览器地址栏按 ⌘V 粘贴扩展页地址，回车'),
    ];
  }
  return [
    t('点下面的按钮后，客户端会打开浏览器、复制好扩展页地址，并在资源管理器里选中扩展文件夹。接着：'),
    t('1. 在浏览器地址栏按 Ctrl+V 粘贴扩展页地址，回车'),
  ];
}

module.exports = { installedBrowsers, guideSteps, MAC_BROWSERS };
