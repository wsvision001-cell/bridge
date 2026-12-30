const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, shell, protocol, WebContentsView, webContents, Notification, globalShortcut, dialog, powerSaveBlocker, powerMonitor, session, clipboard, systemPreferences, sharedTexture, net: electronNet } = require('electron');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline: streamPipeline } = require('node:stream/promises');
function lazyObject(loader) {
  let mod = null;
  const get = () => (mod || (mod = loader()));
  return new Proxy({}, {
    get(_target, prop) {
      const m = get();
      const v = m[prop];
      return typeof v === 'function' ? v.bind(m) : v;
    },
  });
}

const updateDownload = lazyObject(() => require('./update-download.cjs'));
// 更新不把自己踢下线（S1-5）：等空闲装、装完自动拉起、远程更新的取舍、确认框文案（ut）——纯逻辑在 update-gate.cjs（按需懒加载）
const updateGate = lazyObject(() => require('./update-gate.cjs'));
const { getLru, setLru } = require('./bounded-map.cjs');
const { createDownloadGuard, createFailureNotifier, expectedBodyBytes } = require('./downloads.cjs');
const { appendRotatingLog } = require('./rotating-log.cjs');
const createCdpProxy = (...args) => require('./cdp-proxy.cjs').createCdpProxy(...args);
const createLayeredInput = (...args) => require('./layered-input.cjs').createLayeredInput(...args);
const { wireSelectPicker, isPopupTexture } = require('./layered-popup.cjs');
const { loadWin32Native } = require('./win32-native.cjs');
const { queryFastAdminStatus } = require('./fast-admin-status.cjs');
const { createAgentStream } = require('./agent-stream.cjs');
const { createTrayMenu, toNativeTemplate } = require('./tray-menu.cjs');
const { createPageWindowManager, pageKeyForAgentFunc, syncMainBackgroundThrottling } = require('./page-windows.cjs');
// 界面语言（简体中文默认 / English）：t(中文原文) 按当前语言出文案。机制与本地页面怎么接见 i18n.cjs 顶部。
const i18n = require('./i18n.cjs');
const { t } = i18n;

// IPC 只认两类页面：本包自带的本地页（file://：启动页、连接页、控制台、托盘面板、状态条）与当前服务端的页面。
// 主窗口加载的是服务端的网页——服务端换了、或者页面被导航到别处时，preload 暴露的整套本机能力（文件系统、
// 剪贴板、拖出、设备权限档…）不能被别的源调到。所有 handle / on 统一在这里过一道（必须早于任何注册）。
{
  const senderUrl = (e) => { try { return e.senderFrame?.url || e.sender?.getURL?.() || ''; } catch { return ''; } };
  const rawHandle = ipcMain.handle.bind(ipcMain);
  const rawOn = ipcMain.on.bind(ipcMain);
  ipcMain.handle = (channel, fn) => rawHandle(channel, (e, ...args) => {
    const url = senderUrl(e);
    if (!trustedPageUrl(url)) throw new Error('untrusted sender: ' + channel);
    return fn(e, ...args);
  });
  ipcMain.on = (channel, fn) => rawOn(channel, (e, ...args) => {
    if (!trustedPageUrl(senderUrl(e))) { try { e.returnValue = null; } catch {} return; }
    return fn(e, ...args);
  });
}

protocol.registerSchemesAsPrivileged([{
  scheme: 'bridge-workspace',
  privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true },
}]);

// 安装布局与机器身份按平台分（platform/layout.cjs）：macOS 的 .app 布局、数据目录都和 Windows 不同。
const platformLayout = require('./platform/layout.cjs');
// macOS 壳层（应用菜单、菜单栏图标、程序坞、关窗、新版提示）：非 macOS 上每个入口都回原值 / 空操作，调用点不分平台。
const macShell = require('./platform/mac-shell.cjs');
const macApp = require('./platform/mac-app.cjs');
// macOS：登录项（开机自启）、新版提示与手动替换、启动时页面加载卡死的兜底（非 macOS 上都是空操作 / null）
const macLoginItem = require('./platform/mac-login-item.cjs');
const macUpdateFlow = require('./platform/mac-self-update.cjs');
const macMappingAgent = require('./platform/mac-mapping-agent.cjs');
const macLoadWatchdog = require('./platform/mac-load-watchdog.cjs');
let loadWatchdog = null;   // app ready 后装（要用 powerMonitor）；只看主窗口、菜单栏面板、快捷浮窗，非 macOS 恒为 null
// macOS 上的无标题栏窗口：壳自绘右上三键 + 给页面装假的 WCO 几何（Windows 上每个入口都是空操作，见 platform/mac-window-chrome.cjs）
const { createMacWindowChrome } = require('./platform/mac-window-chrome.cjs');
// macOS 多窗口编排（自由窗口 / 复制当前窗口 / 窗口列表 / Dock 菜单 / 智能激活；非 macOS 全部空操作）
const macWindowsMod = require('./platform/mac-windows.cjs');
// macOS 原生截图直贴会话（仅写剪贴板不落盘；非 macOS 全部空操作）
const macScreenshotMod = require('./platform/mac-screenshot.cjs');
// macOS 局域网 HTTP 安全源（启动早期同步写入 Chromium 开关，让 Web Locks / 多窗口共享总线生效；非 macOS 空操作）
const macSecureOrigin = require('./platform/mac-secure-origin.cjs');
const INSTALL_ROOT = platformLayout.installRoot({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, dirname: __dirname });
const configStore = require(path.join(INSTALL_ROOT, 'agent', 'config-store.cjs'));
// 与 agent/client-config.mjs 的 baseDir() 保持一致：便携模式（exe 同级 portable.flag）
// 数据跟着程序走，否则落 %LOCALAPPDATA%\bridge-client。两边算岔了配对信息就对不上。
const CLIENT_HOME = platformLayout.clientHome({ installRoot: INSTALL_ROOT, homedir: os.homedir(), exists: fs.existsSync });
// 本机服务端的 agent ESM 模块（server-setup.mjs / server-run.mjs）自己也算一遍 HOME；显式钉住，保证两边一致。
if (!process.env.BRIDGE_CLIENT_HOME) process.env.BRIDGE_CLIENT_HOME = CLIENT_HOME;
const CONFIG_PATH = path.join(CLIENT_HOME, 'config', 'client.json');
// 连的是哪台 bridge 服务端（server-link.cjs）：
//   remote  —— 别处的服务端（VPS 等），壳只连接、登录走网页；Claude 跑在那边，这台电脑经「设备」接进会话。
//   attach  —— 这台电脑上已有、由它自己托管的 bridge 工程（原「附着形态」）：壳只连不杀。
//   managed —— 本安装包自带的服务端组件（原「成为服务端」）：壳负责拉起与守护。
// 老安装的 role.json 在 client.json 还没有 server 字段时自动换算（serverLink.resolve）。
const serverLink = require('./server-link.cjs');
const serverApi = require('./server-api.cjs');
let serverSpecMemo = null;
function serverSpec() {
  const now = Date.now();
  if (serverSpecMemo && now - serverSpecMemo.at < 1000) return serverSpecMemo.spec;
  const spec = serverLink.resolve({ clientHome: CLIENT_HOME, installRoot: INSTALL_ROOT });
  serverSpecMemo = { at: now, spec };
  return spec;
}
const forgetServerSpec = () => { serverSpecMemo = null; };
const serverOrigin = () => serverSpec().origin;
// 所连服务端支持哪些桌面能力（server-caps.cjs）：本机服务端恒全有；远端按 client.json 里记下的，
// 没记过 = 按全有（旧行为），finishBridgeUp 问到了再说（refreshServerCaps）。
const serverCaps = require('./server-caps.cjs');
function currentServerCaps() {
  const origin = serverOrigin();
  return serverCaps.effective(serverSpec().kind, origin ? serverCaps.cached(clientConfig(), origin) : null);
}
const serverHas = (key) => serverCaps.has(currentServerCaps(), key);
const isAttach = () => serverSpec().kind === 'attach';
const attachRoot = () => (isAttach() ? serverSpec().root : '');
const serverConfigPath = () => serverSpec().configPath || path.join(CLIENT_HOME, 'data', 'config.json');
const VERSION_PATH = path.join(INSTALL_ROOT, 'version.json');
const LOG_DIR = path.join(CLIENT_HOME, 'data', 'logs');
const LOG_FILE = path.join(LOG_DIR, 'desktop.log');
const LOG_MAX_BYTES = 8 * 1024 * 1024;
const LOG_GENERATIONS = 3;
const UPDATE_STATE_PATH = path.join(CLIENT_HOME, 'updates', 'state.json');
const WINDOW_STATE_PATH = path.join(CLIENT_HOME, 'config', 'window.json');
const WORKSPACE_LOCATIONS_PATH = path.join(CLIENT_HOME, 'config', 'workspaces.json');
const WORKSPACE_EVENTS_PATH = path.join(CLIENT_HOME, 'data', 'workspace-events.jsonl');
const WORKSPACE_DESCRIPTOR_PATH = path.join(CLIENT_HOME, 'data', 'workspace-native.json');
const NATIVE_PROFILE = path.join(CLIENT_HOME, 'native-profile');
const SMOKE_MODE = process.env.BRIDGE_DESKTOP_SMOKE === '1';
// 静默自启（--hidden）：开机自启/后台拉起时不弹主窗，托盘待命、热键唤出。
// 只对已就绪形态生效——首次运行必须看得见设置向导（silentStart 在 createWindow 里定）。
// macOS 的登录项带不了参数，改认「这次是不是被登录拉起的」——这要 app ready 之后才读得准，所以是个取值函数、建窗时再取。
const startHidden = macLoginItem.startHidden({ app });
let silentStart = false;
// 窗口 chrome v2：frameless + Windows 原生窗控按钮叠层（WCO，titleBarOverlay）。
// 系统「贴靠布局」悬停菜单等原生行为全部保留，标题栏区域交给页面自绘/拖拽。
// 批4.5 全站走查通过后默认开启（前端全局 no-drag 兜底 + 各页右上避让已部署
// public/app）；BRIDGE_WCO=0 可退回系统边框（前端 feature-detect 自动回落）。
// macOS 没有系统的 WCO 窗控，三键由壳自绘、几何对页面与 Windows 一致（macChrome）；BRIDGE_WCO=0 同样退回系统标题栏。
const WCO_ENABLED = process.env.BRIDGE_WCO !== '0';
const WCO_HEIGHT = 40;
let macWindows = null;
let macScreenshot = null;
const macChrome = createMacWindowChrome({
  BrowserWindow,
  ipcMain,
  height: WCO_HEIGHT,
  log: (line) => log(line),
  isServerWindow: (w, url) => Boolean(
    w && !w.isDestroyed?.()
    && (w === win || Boolean(pageWinMgr?.isPageWindow(w)))
    && sameServerOrigin(url || w.webContents?.getURL?.()),
  ),
  onWindowAction: (w, action, extra) => macWindows?.handleChromeAction(w, action, extra),
  onScreenshotAction: (w, action, extra) => macScreenshot?.handleChromeAction(w, action, extra),
});
// 主窗口这一只到底是不是 frameless：还要看服务端前端会不会自绘标题栏（caps.wco，Muse 现行版等不会）。建窗时定，见 createWindow。
let winWco = false;

app.setName(macShell.appName());
app.setPath('userData', NATIVE_PROFILE);
// S10（#89 方案 2）：不再开 remote-debugging-port——那是个不鉴权的端口，本机任何进程（包括 agent 的 Bash）找到它就能
// 驱动带 admin 身份的主窗口。agent 浏览器的 CDP 改走 broker 转发（cdp-proxy.cjs：webContents.debugger + secret + 方法白名单）。
// 旧版留下的 DevToolsActivePort 顺手删掉，别让人以为端口还在。
try { fs.rmSync(path.join(NATIVE_PROFILE, 'DevToolsActivePort'), { force: true }); } catch {}
if (macShell.windowsSwitches()) app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
// 本机 bridge 走 HTTP/1.1。总线、对话和工作区的长连接占满同源 6 个槽后，
// 新窗口连文档都请求不到。仅放宽回环地址，外部站点仍用 Chromium 默认限制。
app.commandLine.appendSwitch('ignore-connections-limit', '127.0.0.1,localhost');
// 视频不走 DirectComposition 硬件叠加层（MPO）：NVIDIA 高刷 / 带鱼屏上窗口内放视频时，叠加层切换会让整块屏幕闪黑
// （Edge 有驱动侧应用配置兜着不闪，我们的 exe 没有）。代价只是视频多一次合成拷贝；BRIDGE_VIDEO_OVERLAY=1 可恢复。
if (macShell.windowsSwitches() && process.env.BRIDGE_VIDEO_OVERLAY !== '1') app.commandLine.appendSwitch('disable-direct-composition-video-overlays');
// macOS：在 app.whenReady 前把已配置的 http: 服务器 origin 标为安全源，启用 navigator.locks 共享 /api/stream；非 macOS 空操作
const macSecureOrigins = macSecureOrigin.applySecureOrigins({ app, clientHome: CLIENT_HOME, log });
// GPU 进程不进沙箱（2026-11-28 实测）：沙箱里的 GPU 进程每次新建着色器，ANGLE 的 GetVertex/PixelExecutableTask
// 会在 NVIDIA 驱动调用里干等 60–1300ms（多为 100ms 的整数倍，线程 CPU 只有 2–6ms），GPU 主线程卡在
// Program::MainLinkLoadEvent::wait，整窗不出帧——重启客户端或整页重载后，每个分页、每种新画面第一次出现都在转场中途停帧。
// 同一串首开对照：默认 9 次 >20ms 等待、最长停帧 624ms；不进沙箱 0 次。GpuAppContainer 开关都不管用，SkiaGraphite 更糟。
// 代价：内置浏览器打开外部网页时 GPU 进程少一层隔离（渲染进程沙箱照旧）。BRIDGE_GPU_SANDBOX=1 可恢复沙箱。
if (process.platform === 'win32' && process.env.BRIDGE_GPU_SANDBOX !== '1') app.commandLine.appendSwitch('disable-gpu-sandbox');
// 全屏窗口比显示器高 1px（2026-12-15，推测性修复，待维护者在 5090 + 5120×1440@239Hz 上确认）：关掉视频叠加层后，
// 放视频不闪了，但「退出全屏 / 全屏里关掉播放器」还会整屏闪。全屏时页面的交换链恰好等于整块显示器，DWM 会把它
// 提成独立翻转（independent flip / 直接上硬件平面），NVIDIA 对没有驱动配置的 exe 随之切 G-SYNC/VRR 或重排平面；
// 退出全屏降回合成 = 再切一次，就是那一下闪。Edge 有驱动侧应用配置兜着。交换链比显示器多一行就不满足独立翻转条件，
// 全程由 DWM 合成，进出全屏不再切显示模式；多出的那一行在屏幕外看不见。BRIDGE_FS_IFLIP=1 可恢复原样。
if (process.platform === 'win32' && process.env.BRIDGE_FS_IFLIP !== '1') {
  app.on('browser-window-created', (_e, w) => {
    w.on('enter-full-screen', () => {
      // Windows 上这个事件在真正切全屏之前发（Electron 先通知再 SetFullscreen），等这一轮走完再改尺寸
      setTimeout(() => {
        try {
          if (w.isDestroyed() || !w.isFullScreen()) return;
          const d = require('electron').screen.getDisplayMatching(w.getBounds()).bounds;
          w.setBounds({ x: d.x, y: d.y, width: d.width, height: d.height + 1 });
        } catch {}
      }, 0);
    });
  });
}

let win = null;
let setupWin = null;   // 本机服务端「访问信息」小窗（server-setup.html?mode=access），见 openServerSetup
let tray = null;
const dock = macApp.createDock({ app, log });   // 非 macOS 是一组空操作
macWindows = macWindowsMod.createMacWindows({
  app,
  BrowserWindow,
  Menu,
  session: () => session.defaultSession,
  pageWinMgr: () => ensurePageWinMgr(),
  mainWin: () => win,
  serverOrigin,
  surfaceMain: () => surfaceWindow(),
  onScreenshot: () => { macScreenshot?.capture({ mode: 'region' }).catch((error) => log('[mac-screenshot] 截图失败：' + (error?.message || error))); },
  onMenuChange: () => installMacMenu(),
  notify: (text) => {
    if (!text) return;
    try {
      if (Notification.isSupported()) new Notification({ title: shellTitle(), body: String(text), silent: true }).show();
    } catch (error) {
      log('[mac-windows] 系统通知失败：' + (error?.message || error));
    }
  },
  log: (line) => log(line),
});
macScreenshot = macScreenshotMod.createMacScreenshot({
  app,
  BrowserWindow,
  Menu,
  ipcMain,
  nativeImage,
  clipboard,
  dialog,
  shell,
  systemPreferences,
  getScreen: () => require('electron').screen,
  getDesktopCapturer: () => require('electron').desktopCapturer,
  getWindows: () => [
    ...(win ? [win] : []),
    ...(pageWinMgr?.getAllWindows?.() || []),
    ...chatWindows.values(),
  ],
  resolveWindow: () => macWindows.resolveSourceWindow(),
  getHideOnCapture: () => clientConfig().mac?.hideWindowsOnScreenshot === true,
  setHideOnCapture: (val) => {
    updateConfigFile(CONFIG_PATH, {}, (cfg) => ({
      ...cfg,
      mac: { ...(cfg.mac || {}), hideWindowsOnScreenshot: Boolean(val) },
    }), '[mac-screenshot] 写截图隐藏窗口开关失败');
  },
  notify: (text) => {
    if (!text) return;
    try {
      if (Notification.isSupported()) new Notification({ title: shellTitle(), body: String(text), silent: true }).show();
    } catch (error) {
      log('[mac-screenshot] 系统通知失败：' + (error?.message || error));
    }
  },
  log: (line) => log(line),
});
let bridgeProc = null;
const ownedBridgePids = new Set();
const bridgeWatchdogs = new Map();
let isQuitting = false;
// 界面语言必须在第一个 t() 之前定下来（下一行的 runtimeState 就要用）。
i18n.setLang(savedUiLang() || 'zh');
let runtimeState = { state: 'idle', message: t('准备启动'), logFile: LOG_FILE };
let brokerServer = null;
let brokerUrl = '';
// S10：broker 上的 CDP 转发（cdp-proxy.cjs）。两路各一把 secret、各管各的视图：
//   server —— 服务端就在这台电脑上时，它（及 dimensio）的浏览器会话落进本壳；
//   device —— 设备服务自己的浏览器（服务端上的 agent 经设备通道驱动，画面在「这台电脑上的浏览器」窗口里）。
const cdpProxies = {};
let deviceBrokerUrl = '';
const workspaceWatchers = new Map();
const workspaceWatchRetries = new Map();
const workspaceWatchFailures = new Map();
const workspaceCache = new Map();
const workspaceIndexes = new Map();
const WORKSPACE_CACHE_MAX = 128;
const WORKSPACE_INDEX_MAX = 4;
const workspaceThumbCache = new Map();
// agent 浏览器专用 session 分区。**这是缩放能用的前提**：Chromium 的 zoom 存在
// HostZoomMap 里，按【host】索引且【忽略端口】（Electron 42 实测：给 127.0.0.1:A 的
// 视图设 0.5，同 session 里 127.0.0.1:B 的宿主窗口一起被缩成 0.5），同 session 内
// 谁都躲不掉。换独立分区后 zoom map 各管各的（同一实测：分区视图缩放，宿主与默认
// session 的视图纹丝不动）。顺带把 agent 浏览的 cookie/存储与 app 自己隔开。
const AGENT_BROWSER_PARTITION = 'persist:agent-browser';

// ── 同层浏览器（2026-11-20）────────────────────────────────────────────────────────
// 以前 agent 浏览器是 WebContentsView：OS 级控件，恒压在整页 DOM 之上，只能按面板矩形「贴」上去。
// 于是卡片换位、分页休眠、设置页 / 菜单 / 弹窗盖上来……每多一种 DOM 变化就得多补一处让位逻辑，
// 漏一处网页就糊在别的界面上（08-20、09-28、10-20、11-17、11-20 都是它）。
// 现在 = 离屏渲染（offscreen + useSharedTexture）：页面在隐藏窗口里照常排版合成，每帧 GPU 纹理经
// sharedTexture 零拷贝送到主窗渲染进程，preload 画进面板里的 <canvas>——网页就是 DOM 里的一个元素，
// 层级、裁剪、圆角、变换、透明度、休眠全听 CSS 的，再没有「贴一层表面」。输入由 preload 从画布收集，
// 按画面比例换回页面坐标经 sendInputEvent 送进去；输入法走 CDP Input.imeSetComposition / insertText。
// 离屏渲染本来就不看窗口可见性，renderHost 那套「屏幕外窗口保活」对它不再需要；远端直播、agent 截图照旧走 CDP。
// BRIDGE_BROWSER_LAYERED=0 退回 WebContentsView 老路（排查用）。
const LAYERED_BROWSER = process.env.BRIDGE_BROWSER_LAYERED !== '0'
  && typeof sharedTexture?.importSharedTexture === 'function'
  && typeof sharedTexture?.sendSharedTexture === 'function';

// 每个 agent 浏览器 target 一个 WebContentsView。entry = { view, contents, parent }。
// parent: 'host'（停在屏幕外 renderHost 持续渲染）| 'main'（挂主窗面板位置，用户可见）。
const browserViews = new Map();
let mountedTarget = '';
// 屏幕外渲染宿主：一个 show 但挪到屏幕外的窗口。禁用 CalculateNativeWinOcclusion 后，
// 挂在这里的视图持续合成 —— 面板没打开 / 远端手机看直播 / agent 后台截图时帧才诚实
//（主窗里 setVisible(false) 的视图会被合成器整个跳过，screencast 静默、截图拿旧帧）。
let renderHost = null;
const RENDER_HOST_OFFSET = -32000;
let updateState = loadJson(UPDATE_STATE_PATH, { state: 'none' });

// 这台电脑当「设备」（device-agent.cjs）：服务端上的 agent 经出站设备通道来操作它。桌面执行层、
// 状态条与急停、权限档（off / observe / control，下面这组 localPc* 状态）都在这个主进程里；
// agent 只经服务端的设备工具间接用到，拿不到 Electron / Node 的任何能力。
let deviceAgent = null;
let deviceRegTimer = null;
let deviceRegBusy = null;
// 设备归哪个账号：跟网页此刻用的账号走（网页报来的登录令牌，只放内存），见 device-owner.cjs
const { createPageAuth, decideRegistration } = require('./device-owner.cjs');
const pageAuth = createPageAuth();
// 这个服务端说这台电脑已被吊销（401 revoked / 登记回 409）：每分钟的自动登记先缓一缓——不是永久停：
// 网页是单页应用，退出再登录不刷新页面、也不会通知这里，所以每 10 分钟仍试一次（服务端回 409 的代价很低），
// 页面重新加载、网页调 device.refresh、托盘手动时立刻解开。账号停用 / 删除（401 account）不缓：停用期间登不上、
// 登记本来就成不了，重新启用后每分钟的定时器自己就登记回来。
let deviceRegHold = '';
let deviceRegHoldAt = 0;
const DEVICE_REG_HOLD_RETRY_MS = 10 * 60_000;
const holdDeviceReg = (origin) => { deviceRegHold = origin || ''; deviceRegHoldAt = Date.now(); };
// 最近一次登记为什么没成（目前只记服务端明说的「已被吊销」）：device:refresh 带回给网页，网页据此提示用户重新登录，
// 不然切换账号后电脑悄悄登记不上、界面毫无动静。每次登记开跑时清掉。
let deviceRegRefusal = null;
let localPcModulePromise = null;
let localPcBannerTimer = null;
let localPcIndicator = null;
let localPcInFlight = 0;        // broker 里正在执行的桌面操作数：有活在跑时状态条不收
let localPcCurrent = null;      // 正在执行的那次 { action, args }，用来把执行层的事件翻成状态条上的话
let localPcNotifiedSince = 0;
let localPcGrantVersion = 0;
let localPcState = { mode: 'off', active: false, source: '', lastAction: '', lastAt: 0, since: 0, activeUntil: 0 };

const FILE_TYPES = {
  txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8', json: 'application/json; charset=utf-8',
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  pdf: 'application/pdf', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', flac: 'audio/flac', ogg: 'audio/ogg',
};
const fileType = (file) => FILE_TYPES[path.extname(file).slice(1).toLowerCase()] || 'application/octet-stream';
const {
  isInside,
  resolveUnderRoot,
  safeName: safeWorkspaceName,
  uniqueDestination,
  placeExclusive,
  renameReplacing,
  locationIdForPath,
  isNoisyWorkspacePath,
  isDriveRoot,
} = require('./workspace-paths.cjs');
const {
  EMPTY_STATE: EMPTY_AGENT_STATE,
  normalize: normalizeAgentPolls,
  diff: diffAgentState,
  notificationFor: agentNotificationFor,
  summary: agentSummary,
} = require('./agent-watch.cjs');
const badgeIcon = (...args) => require('./badge-icon.cjs').badgeIcon(...args);
const shortcutSpec = require('./shortcuts.cjs');
// 设备能力在各平台上的差异（终端体检、桌面操控的按平台实现、可接管的浏览器）都在 platform/ 下
const platformPty = require('./platform/pty-support.cjs');
const desktopControl = require('./platform/desktop-control.cjs');
const webBridgeBrowserList = require('./platform/web-bridge-browsers.cjs');
const serverProcess = require('./server-process.cjs');
const keepOnline = require('./keep-online.cjs');
const autostartLib = require('./autostart.cjs');
const openCompressWizard = (...args) => require('./compress-wizard.cjs').openCompressWizard(...args);
const { createLocalPcIndicator } = require('./local-pc-indicator.cjs');

let _dirSizer = null;
const dirSizer = lazyObject(() => (_dirSizer || (_dirSizer = require('./dir-size.cjs').createDirSizer())));
let _fileClipboard = null;
const fileClipboard = lazyObject(() => (_fileClipboard || (_fileClipboard = require('./file-clipboard.cjs').createFileClipboard())));

function loadJson(file, fallback = {}) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch { return fallback; }
}

function currentVersion() {
  const v = loadJson(VERSION_PATH, {});
  return { version: String(v.version || app.getVersion()), builtAt: v.builtAt || '', bridgeCommit: v.bridgeCommit || '' };
}

function clientConfig() { return loadJson(CONFIG_PATH, {}); }

// 界面语言存在壳自己的 client.json 的 ui.lang（与通知开关、快捷键同一处，三种形态都有这份文件）。
// 回 'zh' | 'en'；'' = 从没选过（按中文）。
function savedUiLang() { return i18n.normalizeLang(clientConfig().ui?.lang); }

function updateConfigFile(file, fallback, mutate, label) {
  try {
    return configStore.updateJsonFileLocked(file, fallback, mutate);
  } catch (error) {
    log(`${label}：${error.message}`);
    return null;
  }
}

// 服务端就在这台电脑上（attach / managed）：壳可以种管理员 cookie、读它的配置、注册原生浏览器宿主。
const isServerRole = () => serverSpec().local === true;

function serverConfig() { return isServerRole() ? loadJson(serverConfigPath(), {}) : {}; }

// 与 agent/server-setup.mjs 的 isServerInitialized 同一判定。
function isServerInitialized() {
  const cfg = serverConfig();
  return Boolean(cfg.token && cfg.vaultPath);
}

// 「可以拉起 / 连上服务端了吗」：remote 有地址就行，attach 恒就绪（配置缺失由连接时报错），managed 看初始化。
function isProvisioned() {
  const kind = serverSpec().kind;
  if (kind === 'remote' || kind === 'attach') return true;
  if (kind === 'managed') return isServerInitialized();
  return false;
}

// 本机服务端的初始化逻辑住在 agent/server-setup.mjs——GUI 向导与 CLI 共用一份。
let serverSetupModulePromise = null;
function loadServerSetupModule() {
  if (!serverSetupModulePromise) {
    const { pathToFileURL } = require('node:url');
    serverSetupModulePromise = import(pathToFileURL(path.join(INSTALL_ROOT, 'agent', 'server-setup.mjs')).href);
  }
  return serverSetupModulePromise;
}

// 改连另一台服务端：写 client.json 的 server（保全其余字段），旧的 role.json 不再参与判定。
function saveServerChoice(server) {
  const ok = updateConfigFile(CONFIG_PATH, {}, (cfg) => ({ ...cfg, server }), '[server] 写服务器地址失败');
  forgetServerSpec();
  forgetDeviceLink();
  forgetPrimaryRoot();
  macWindows.onWindowsChanged();
  macSecureOrigins.noteOriginChanged(serverOrigin());
  agentStream?.reset();
  return Boolean(ok);
}

function sameServerOrigin(url) {
  const origin = serverOrigin();
  if (!origin) return false;
  try { return new URL(String(url || '')).origin === origin; } catch { return false; }
}

// 本包自带的页面（file:// 落在程序目录里）或当前服务端的页面
function trustedPageUrl(url) {
  let u;
  try { u = new URL(String(url || '')); } catch { return false; }
  if (u.protocol === 'file:') {
    try {
      const { fileURLToPath } = require('node:url');
      const file = path.resolve(fileURLToPath(u)).toLowerCase();
      return file.startsWith(path.resolve(__dirname).toLowerCase() + path.sep);
    } catch { return false; }
  }
  return sameServerOrigin(u.href);
}

// S9：本机服务端设置向导 / 「访问信息」的通道只给本包自带的页面（file://），而且这台电脑的服务端得是本包自带的那套
// （或还没选服务器）——连远端服务器时，远端网页调不到这里：拿不到本机服务端的管理员令牌，也改不了它的配置。
function localSetupSender(e) {
  let url = '';
  try { url = e.senderFrame?.url || e.sender?.getURL?.() || ''; } catch {}
  if (!/^file:/i.test(url) || !trustedPageUrl(url)) return false;
  // 只有瘦客户端的平台没有本机服务端可设置：整条通道关死（其中的凭据校验会从这台电脑直连模型接口）
  if (platformLayout.thinClientOnly()) return false;
  const kind = serverSpec().kind;
  return kind === 'managed' || kind === '';
}
function requireLocalSetup(e) {
  if (!localSetupSender(e)) throw new Error(t('仅此电脑上的本机服务端设置页可使用此功能'));
}

// S6：主窗口停在设置向导上时（首次设置的启动进度 → 公网访问 → 完成页；重新配置的编辑页），服务就绪后不自动切主页——
// 令牌和地址留给人抄、正在填的内容不被冲掉，等页面上点「进入 bridge」/「取消」（server:enter）。
// 只看主窗口当前是不是向导页，不另记标志：托盘「重新配置…」赶上一次还没跑完的冷启动时，标志会被清掉、向导被整页换走（审查）。
const onWizardPage = () => {
  try { return /\/server-setup\.html(?:[?#]|$)/i.test(win?.webContents.getURL() || ''); } catch { return false; }
};
// 本地页窗口的底色跟系统深浅色走（墨与象牙：深 #100f0d / 浅 #f2f0eb），页面画出来之前不闪白；页面载好后 ink.js 再按实际配色同步
const themeBg = () => (require('electron').nativeTheme.shouldUseDarkColors ? '#100f0d' : '#f2f0eb');

function connectionPublicState() {
  const spec = serverSpec();
  return {
    kind: spec.kind,
    origin: spec.origin,
    local: Boolean(spec.local),
    configured: Boolean(spec.kind),
    // 本机服务端设置好了没有（连接页的「返回」据此决定回向导还是回主页）
    initialized: spec.kind === 'managed' ? isServerInitialized() : Boolean(spec.kind),
    serverComponent: serverLink.hasServerComponent(INSTALL_ROOT),
    // 这个平台只有瘦客户端（macOS）：连接页不提「在这台电脑上装服务端」
    thinClientOnly: platformLayout.thinClientOnly(),
    hostname: os.hostname(),
    version: currentVersion().version,
  };
}

// 连接页上「测试连接」：看这个地址是不是一台 bridge 服务端（/healthz 应答 + /api/auth 认得出）。
async function probeServerOrigin(raw) {
  const origin = serverLink.normalizeOrigin(raw);
  if (!origin) return { ok: false, error: t('地址无效。请输入以 https:// 开头的完整地址，仅本机或局域网地址可使用 http。') };
  const { net } = require('electron');
  const local = serverLink.isPrivateHost(new URL(origin).hostname);
  const get = (p) => (local ? fetch(origin + p, { cache: 'no-store', signal: AbortSignal.timeout(6000) })
    : net.fetch(origin + p, { cache: 'no-store', signal: AbortSignal.timeout(10000) }));
  try {
    const h = await get('/healthz');
    if (!h.ok) return { ok: false, origin, error: t('服务器返回 {status}，可能不是 Bridge 服务器', { status: h.status }) };
    const a = await get('/api/auth');
    const body = await a.json().catch(() => null);
    if (!body || !('kind' in body || 'agents' in body)) return { ok: false, origin, error: t('此地址不是 Bridge 服务器') };
    return { ok: true, origin, multiUser: Boolean(body.features?.multiUser) };
  } catch (error) {
    return { ok: false, origin, error: t('无法连接：{reason}', { reason: String(error?.message || error) }) };
  }
}

// 连接页 / 设置页改服务器：{ kind: 'remote', origin } 或 { kind: 'managed' }（本包自带的服务端组件）。
async function setServerConnection(payload) {
  const kind = payload.kind === 'managed' ? 'managed' : 'remote';
  let server;
  if (kind === 'managed') {
    if (!serverLink.hasServerComponent(INSTALL_ROOT)) return { ok: false, error: t('此电脑未安装服务端组件，请重新安装并勾选「同时在本机安装 Bridge 服务端」') };
    server = { kind: 'managed' };
  } else {
    const probe = await probeServerOrigin(payload.origin);
    if (!probe.ok) return probe;
    server = { kind: 'remote', origin: probe.origin };
  }
  // 服务器没换（连接页上点了「继续用这台电脑」、填回原来的地址）：服务好好的就直接回主页，启动还在路上就回启动页等它——
  // 别清 runtimeBooted 重拉：对本机服务端那是 taskkill 后重起，正在跑的会话全断（审查）。
  const spec = serverSpec();
  if (spec.kind === server.kind && (server.kind === 'managed' || spec.origin === server.origin) && isProvisioned()) {
    if (runtimeState.state === 'ready' && bridgeUpDone) { await switchMainToBridge(); return { ok: true, origin: serverOrigin() }; }
    if (bridgeStarts > 0) { await showBootPage(); return { ok: true, origin: serverOrigin(), starting: true }; }
  }
  const before = serverOrigin();
  // 改连远端后 serverConfig() 就读不到本机服务端的令牌了：先记下，停沿用来的实例时要用它认 self
  const ownToken = spec.kind === 'managed' ? String(serverConfig().token || '') : '';
  if (!saveServerChoice(server)) return { ok: false, error: t('配置保存失败，请查看 desktop.log') };
  log(`[server] 改连 ${server.kind === 'managed' ? '本机服务端' : server.origin}`);
  // 换了服务器：设备通道断开（令牌按 origin 各存一份，回到旧服务器时还认），本机服务端子进程按需停/起，旧服的独立分页窗口一并收掉
  if (before !== serverOrigin()) {
    pageWinMgr?.closeAll('换了服务器');
    deviceAgent?.stop('换了服务器');
    deviceAgent?.forgetGrants();
    // macOS：旧服务器下发的自动挂载（挂的卷、钥匙串里的 NAS 凭据）不留在这台电脑上；非 macOS 是空操作
    if (before) macMapping.revoke().catch((error) => log('[mac-mapping] 换服务器后清理自动挂载失败：' + error.message));
    localPcAppGrants.clear();
  }
  if (server.kind === 'remote') stopOwnRuntime({ token: ownToken }).catch((error) => log('[server] 停本机服务端失败：' + error.message));
  refreshTray();
  if (server.kind === 'managed' && !isServerInitialized()) {
    setRuntime('idle', t('等待初始化'));
    pauseServerWatch();
    // 向导「你好」里选了「用这台电脑当服务器」：页面就是向导本身，接着在原页上初始化，别整页重载打断它的动画
    if (!onWizardPage()) win?.loadFile(path.join(__dirname, 'server-setup.html'), { query: { lang: i18n.getLang() } }).catch(() => {});
    return { ok: true, next: 'setup' };
  }
  // 从向导页（「你好」里连远端 / 回到已设置好的本机服务端）过来：先回启动页等它——向导页上 finishBridgeUp 不会自己切主页（S6）
  if (onWizardPage()) await showBootPage();
  runtimeBooted = false;
  bootRuntime().catch((error) => setRuntime('error', error.message, { error: error.stack }));
  return { ok: true, origin: serverOrigin() };
}

// 连上服务器 / 本机服务端设置好以后把运行时拉起来（原生浏览器宿主 + startBridge）。runtimeBooted 只防同一时刻重复拉；
// 换服务器、设置向导写完配置都要先把它清掉再调（broker 是幂等的，startBridge 会按新配置重起）——S3。
let runtimeBooted = false;
async function bootRuntime() {
  if (runtimeBooted) return;
  runtimeBooted = true;
  try {
    await startBrowserBroker();
  } catch (error) {
    log('[broker] 启动失败：' + (error.stack || error.message));
    setRuntime('error', t('原生浏览器初始化失败，请重启客户端'));
    return;
  }
  await startBridge();
}

function log(line) {
  try {
    appendRotatingLog(
      LOG_FILE,
      `${new Date().toISOString()} ${String(line).replace(/\r?\n/g, '\n  ')}\n`,
      { maxBytes: LOG_MAX_BYTES, generations: LOG_GENERATIONS },
    );
  } catch { /* logging must never take the app down */ }
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function broadcast(channel, payload) {
  send(channel, payload);
  pageWinMgr?.broadcast(channel, payload);
  if (quickWin && !quickWin.isDestroyed()) quickWin.webContents.send(channel, payload);
  // 服务控制台是掉线时唯一还活着的界面，运行时/健康状态必须也发给它。
  if (consoleWin && !consoleWin.isDestroyed()) consoleWin.webContents.send(channel, payload);
  // 「访问信息」小窗（本机服务端）：语言切换、运行时状态跟着走
  if (setupWin && !setupWin.isDestroyed()) setupWin.webContents.send(channel, payload);
}

function setRuntime(state, message, extra = {}) {
  runtimeState = { ...runtimeState, ...extra, state, message, logFile: LOG_FILE };
  broadcast('runtime:state', runtimeState);
  log(`[runtime] ${state}: ${message}`);
  scheduleKeepOnline(state);   // 本机服务端起来 / 停下：保持在线跟着走（S1-3）
}

function setUpdate(next) {
  updateState = { ...next, updatedAt: Date.now() };
  try {
    fs.mkdirSync(path.dirname(UPDATE_STATE_PATH), { recursive: true });
    fs.writeFileSync(UPDATE_STATE_PATH, JSON.stringify(updateState, null, 2));
  } catch { /* update remains usable for this process */ }
  broadcast('update:state', updateState);
  return updateState;
}

// ── 本机 Agent：短期桌面 capability broker ────────────────────────────────

const {
  normalizeMode: normalizeLocalPcMode,
  OBSERVE_ACTIONS: OBSERVE_LOCAL_PC_ACTIONS,
  AX_ACTIONS,
  AX_LINGER_MS,
  accessibilityWanted,
  normalizeOptions: normalizeLocalPcOptions,
  appKey: localPcAppKey,
  appLabel: localPcAppLabel,
  isSensitiveApp: isSensitiveLocalPcApp,
  decideApp: decideLocalPcApp,
} = require('./local-pc-policy.cjs');

// 设备权限档存在壳自己的 client.json（三种服务端都一样）。老版本存在本机服务端的 config.json 里
// （本机 Agent 时代的 localPc.mode），升级后第一次读还认那份；从没设过的按「观察」——能看不能动，
// 要动的那一步弹窗问人（device-agent.cjs）。
function configuredLocalPcMode() {
  const own = clientConfig().localPc?.mode;
  if (own) return normalizeLocalPcMode(own);
  const legacy = serverConfig().localPc?.mode || serverConfig().localPcMode;
  return legacy ? normalizeLocalPcMode(legacy) : 'observe';
}

// ── 「控制」档下的可选项（local-pc-policy.cjs 的 normalizeOptions）与「始终允许」的程序名单 ──
// 都存在 client.json 的 localPc 里。默认不收紧：操作范围不限制、指针走真鼠标、Esc 叫停开着。
function localPcOptions() { return normalizeLocalPcOptions(clientConfig().localPc); }
function localPcApps() {
  const list = clientConfig().localPc?.apps;
  return Array.isArray(list) ? list.filter((a) => a && (a.path || a.process)).slice(0, 200) : [];
}
// 「本会话允许」的程序：会话 → appKey → 到期时间（一小时，同设备授权弹窗）。不落盘，重启客户端即清
const localPcAppGrants = new Map();
let localPcHooks = null;        // 执行层的 Esc 急停 / 真人输入检测装没装上（null＝还不知道）
let localPcAppConsentChain = Promise.resolve();

function persistLocalPcOptions(patch) {
  const next = normalizeLocalPcOptions({ ...localPcOptions(), ...(patch && typeof patch === 'object' ? patch : {}) });
  const updated = updateConfigFile(CONFIG_PATH, {}, (cfg) => ({ ...cfg, localPc: { ...(cfg.localPc || {}), ...next } }), '[device] 写操作选项失败');
  if (!updated) return false;
  if (next.scope !== 'apps') localPcAppGrants.clear();
  emitLocalPcState();
  return true;
}

// 改选项。把「按应用授权」放开成「不限制」是放宽权限：和升到「控制」档一样，要在这台电脑上当面确认
async function requestLocalPcOptions(patch) {
  const cur = localPcOptions();
  const next = normalizeLocalPcOptions({ ...cur, ...(patch && typeof patch === 'object' ? patch : {}) });
  if (cur.scope === 'apps' && next.scope === 'all') {
    const result = await dialog.showMessageBox(win && win.isVisible() ? win : undefined, {
      type: 'warning',
      title: t('不再按应用授权？'),
      message: t('改为「不限制」后，「控制」档位下的 agent 可直接操作此电脑上的任何程序，不再逐个确认。'),
      buttons: [t('改为不限制'), t('取消')],
      defaultId: 1,
      cancelId: 1,
    });
    if (result.response !== 0) return localPcPublicState();
  }
  persistLocalPcOptions(next);
  localPcAudit('options', 'user', true, `scope=${next.scope} pointer=${next.pointer} esc=${next.escStop}`);
  return localPcPublicState();
}

function forgetLocalPcApp(key) {
  const want = String(key || '').toLowerCase();
  if (!want) return localPcPublicState();
  updateConfigFile(CONFIG_PATH, {}, (cfg) => {
    const list = Array.isArray(cfg.localPc?.apps) ? cfg.localPc.apps : [];
    return { ...cfg, localPc: { ...(cfg.localPc || {}), apps: list.filter((a) => localPcAppKey(a) !== want) } };
  }, '[device] 写应用名单失败');
  for (const grants of localPcAppGrants.values()) grants.delete(want);
  emitLocalPcState();
  return localPcPublicState();
}

function rememberLocalPcApp(app) {
  const key = localPcAppKey(app);
  updateConfigFile(CONFIG_PATH, {}, (cfg) => {
    const list = (Array.isArray(cfg.localPc?.apps) ? cfg.localPc.apps : []).filter((a) => localPcAppKey(a) !== key);
    list.push({ path: String(app.path || ''), process: String(app.process || ''), name: localPcAppLabel(app), at: new Date().toISOString() });
    return { ...cfg, localPc: { ...(cfg.localPc || {}), apps: list.slice(-200) } };
  }, '[device] 写应用名单失败');
  emitLocalPcState();
}

// 「按应用授权」：执行层在动手前问「这一步动的是这个程序，放不放行」。弹窗串行；90 秒没人点按拒绝。
async function authorizeLocalPcApp(app, action, who = {}) {
  const session = String(who.session || who.by || 'agent');
  const key = localPcAppKey(app);
  const now = Date.now();
  const grants = localPcAppGrants.get(session);
  const granted = new Set(grants ? [...grants].filter(([, until]) => until > now).map(([k]) => k) : []);
  const state = { scope: localPcOptions().scope, allowed: localPcApps(), granted };
  if (decideLocalPcApp(state, app) === 'allow') return true;
  const ask = async () => {
    // 排队等前一个弹窗的这段时间里，同一个程序可能已经被放行了
    const again = localPcAppGrants.get(session);
    if (again && (again.get(key) || 0) > Date.now()) return 'session';
    if (!isSensitiveLocalPcApp(app) && localPcApps().some((a) => localPcAppKey(a) === key)) return 'always';
    return askLocalPcAppConsent(app, action, who);
  };
  const answer = await (localPcAppConsentChain = localPcAppConsentChain.then(ask, ask));
  if (answer === 'always') { rememberLocalPcApp(app); return true; }
  if (answer === 'session') {
    if (!localPcAppGrants.has(session)) localPcAppGrants.set(session, new Map());
    localPcAppGrants.get(session).set(key, Date.now() + 3600_000);
    if (localPcAppGrants.size > 64) localPcAppGrants.delete(localPcAppGrants.keys().next().value);
    return true;
  }
  return false;
}

async function askLocalPcAppConsent(app, action, who = {}) {
  const name = localPcSourceName(who.by);
  const label = localPcAppLabel(app);
  const sensitive = isSensitiveLocalPcApp(app);
  const parent = win && !win.isDestroyed() && win.isVisible() ? win : undefined;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90_000);
  try {
    const lines = [];
    if (app.path) lines.push(String(app.path));
    if (app.title && !app.launch) lines.push(t('窗口：{title}', { title: clipText(app.title, 60) }));
    if (who.title) lines.push(t('来自会话「{title}」。', { title: who.title }));
    lines.push(sensitive
      ? t('此程序属于密码管理、系统安全或凭据类，仅可按会话授权。「本会话允许」：此会话 1 小时内不再询问。')
      : t('「本会话允许」：此会话 1 小时内不再询问。「始终允许」：此后操作该程序不再询问，可在「设置 › 让 agent 操作此电脑」中移除。'));
    const buttons = sensitive ? [t('本会话允许'), t('拒绝')] : [t('本会话允许'), t('始终允许'), t('拒绝')];
    const r = await dialog.showMessageBox(parent, {
      type: 'question',
      title: t('{name} 请求操作「{app}」，是否允许？', { name, app: label }),
      message: app.launch ? t('{name} 请求启动「{app}」，是否允许？', { name, app: label }) : t('{name} 请求操作「{app}」，是否允许？', { name, app: label }),
      detail: lines.join('\n'),
      buttons,
      defaultId: buttons.length - 1,
      cancelId: buttons.length - 1,
      noLink: true,
      signal: ctrl.signal,
    });
    const answer = r.response === 0 ? 'session' : (!sensitive && r.response === 1) ? 'always' : 'deny';
    localPcAudit('app_consent', who.by, answer !== 'deny', `${answer} · ${label} · ${action}`);
    return answer;
  } catch {
    return 'deny';
  } finally { clearTimeout(timer); }
}

// Electron 默认只在检测到读屏软件时才生成网页内容的无障碍树，UI Automation 读 bridge 自己的界面只拿到几层空 Pane，
// Agent 只能截图猜坐标。所以 agent 要读界面 / 按控件操作时（AX_ACTIONS）由我们按需打开，闲置两分钟后还原。
// 10-20 起曾经「档位不是关闭就常开」：会话流式输出时每次 DOM 变化都要序列化整棵树发给主进程，
// 主进程 CPU 从 ~0% 涨到 120%+，整窗发卡（10-21 对照实验，T1）。
// 只还原我们自己开的那份：读屏软件 / 系统打开的无障碍树不归我们管，别误关。
let axForcedByUs = false;
let axUntil = 0;
let axTimer = null;
let axWarmup = null;   // 刚打开、Chromium 还在建树的那段等待：并发的读界面动作一起等它，别有一个读到空 Pane

function releaseAccessibility(reason) {
  if (axTimer) { clearInterval(axTimer); axTimer = null; }
  axUntil = 0;
  if (!axForcedByUs) return;
  axForcedByUs = false;
  try {
    if (app.isAccessibilitySupportEnabled()) app.setAccessibilitySupportEnabled(false);
    log('[device] 收起无障碍树（' + reason + '）');
  } catch (error) { log('[device] 关闭无障碍支持失败：' + error.message); }
}

async function ensureAccessibility(ms = AX_LINGER_MS) {
  if (!app.isReady()) return;
  axUntil = Math.max(axUntil, Date.now() + ms);
  if (!app.isAccessibilitySupportEnabled()) {
    try {
      app.setAccessibilitySupportEnabled(true);
      axForcedByUs = true;
      log('[device] 按需打开无障碍树');
    } catch (error) { log('[device] 打开无障碍支持失败：' + error.message); return; }
    // Chromium 收到开关后要先把整棵树建出来，紧接着读只会拿到空 Pane
    const warmup = new Promise((resolve) => setTimeout(resolve, 400));
    axWarmup = warmup;
    warmup.then(() => { if (axWarmup === warmup) axWarmup = null; });
  }
  if (axWarmup) await axWarmup;
  if (axForcedByUs && !axTimer) {
    axTimer = setInterval(() => {
      if (accessibilityWanted({ mode: configuredLocalPcMode(), inFlight: localPcInFlight, until: axUntil })) return;
      releaseAccessibility('闲置');
    }, 5000);
    axTimer.unref?.();
  }
}

// 档位改成关闭：我们开的那份立刻还原。（开着的档位不再预先强开，见上。）
function syncLocalPcAccessibility() {
  try {
    if (!app.isReady()) return;
    if (configuredLocalPcMode() === 'off') releaseAccessibility('档位关闭');
  } catch (error) { log('[device] 切换无障碍支持失败：' + error.message); }
}

function persistLocalPcMode(mode) {
  const next = normalizeLocalPcMode(mode);
  const updated = updateConfigFile(CONFIG_PATH, {}, (cfg) => {
    const out = { ...cfg, localPc: { ...(cfg.localPc || {}), mode: next } };
    delete out.localPcMode;
    return out;
  }, '[device] 写权限档失败');
  if (!updated) return false;
  localPcGrantVersion++;
  localPcState = { ...localPcState, mode: next, active: false, activeUntil: 0 };
  if (next === 'off') {
    loadLocalPcModule().then((m) => m.shutdownDesktop?.()).catch(() => {});
    hideLocalPcIndicator();
    deviceAgent?.stop('设备档位改成了关闭');
    deviceAgent?.forgetGrants();
    localPcAppGrants.clear();
  } else {
    // 档位进了设备自报（X-Bridge-Client），重连一次服务端就看到新档位
    deviceAgent?.restart();
  }
  syncLocalPcAccessibility();
  emitLocalPcState();
  refreshTray();
  return true;
}

function shortcutDisplay(accelerator) {
  return shortcutSpec.display(accelerator);
}

function registeredShortcut(id) {
  const { items } = shortcutSpec.resolve(savedShortcuts());
  const item = items.find((entry) => entry.id === id);
  const failed = shortcutFailures.find((entry) => entry.id === id);
  return item?.enabled && item.accelerator && !failed ? shortcutDisplay(item.accelerator) : '';
}

function localPcStopShortcut() {
  return registeredShortcut('stop-local-pc');
}

function localPcPublicState() {
  const now = Date.now();
  return {
    ...localPcState,
    pid: process.pid,
    mode: configuredLocalPcMode(),
    active: configuredLocalPcMode() !== 'off' && now < (localPcState.activeUntil || 0),
    shortcut: localPcStopShortcut(),
    device: deviceAgent ? deviceAgent.status() : null,
    // 设置 · 设备「浏览器扩展」一行：连着的 Web Bridge 浏览器（扩展连上 / 断开经 hub.onChange 重发本状态）
    webBridge: { browsers: webBridgeHub ? webBridgeHub.browsers().map((b) => b.label) : [] },
    // 「控制」档下的可选项与「始终允许」的程序；hooks＝Esc 叫停在这台电脑上装没装上（null＝还没用过，不知道）
    options: localPcOptions(),
    apps: localPcApps().map((a) => ({ key: localPcAppKey(a), name: a.name || localPcAppLabel(a), path: String(a.path || '') })),
    hooks: localPcHooks,
  };
}

// 设备通道状态变化、agent 操作电脑的每一步（每条 op、每个桌面动作）都要广播 + 刷托盘：两条 IPC 广播到所有窗口、
// 托盘面板重拼一遍。agent 连着干活时一秒十几次（R1/R2），走 scheduleLocalPcState 在 250ms 内合并成一次。
// 用户亲手改档位等低频路径照旧当场 emitLocalPcState。
const LOCAL_PC_FLUSH_MS = 250;
let localPcFlushTimer = null;
let localPcTrayDue = false;   // 合并窗口里排着一次托盘刷新

function emitLocalPcState() {
  if (localPcFlushTimer) { clearTimeout(localPcFlushTimer); localPcFlushTimer = null; }
  const state = localPcPublicState();
  broadcast('local-pc:state', state);
  runtimeState = { ...runtimeState, localPc: state };
  broadcast('runtime:state', runtimeState);
  // 排着的那次也在这里了结：广播已经现发了，托盘一并刷掉（别让它晚 250ms 还停在旧状态）
  if (localPcTrayDue) { localPcTrayDue = false; refreshTray(); }
}

function scheduleLocalPcState() {
  localPcTrayDue = true;
  if (localPcFlushTimer) return;
  localPcFlushTimer = setTimeout(() => {
    localPcFlushTimer = null;
    emitLocalPcState();
  }, LOCAL_PC_FLUSH_MS);
  localPcFlushTimer.unref?.();
}

// 设备执行层（看屏幕、鼠标键盘、UI Automation）与浏览器动作都是 bridge 源码里的 ESM 模块（零第三方依赖）。
// 安装包把它们放在 app\src 下；连本机已有工程（attach）时直接用那份工程的 src；开发直跑时用相邻的 bridge 仓。
function deviceRuntimeRoot() {
  const candidates = [
    isAttach() ? attachRoot() : '',
    platformLayout.deviceRuntimeDir(INSTALL_ROOT),
    process.env.BRIDGE_DEVICE_RUNTIME_ROOT || '',
    path.resolve(INSTALL_ROOT, '..', '..', 'claude-bridge'),
    // 源码直跑：本仓库根（client 的上一级）就带着 src/runtime
    app.isPackaged ? '' : path.resolve(INSTALL_ROOT, '..'),
  ].filter(Boolean);
  const probe = platformLayout.deviceRuntimeProbe();
  return candidates.find((root) => fs.existsSync(path.join(root, probe))) || candidates[0];
}

// 设备终端（pty.open）要 node-pty——N-API 原生模块，Electron 直接能载。安装包里它在 app\node_modules，
// 开发直跑 / 连本机工程时用那份工程的。都载不到就不报 'pty' 能力，终端面板那边会说明原因。
let nodePtyMemo;
let nodePtyDir = '';
function loadNodePty() {
  if (nodePtyMemo !== undefined) return nodePtyMemo;
  nodePtyMemo = null;
  for (const root of [...new Set([deviceRuntimeRoot(), platformLayout.deviceRuntimeDir(INSTALL_ROOT)])]) {
    const dir = path.join(root, 'node_modules', 'node-pty');
    if (!fs.existsSync(path.join(dir, 'package.json'))) continue;
    try { nodePtyMemo = require(dir); nodePtyDir = dir; platformPty.reportAtLoad(dir, log); break; } catch (error) { log('[device] node-pty 载入失败：' + (error?.message || error)); }
  }
  if (!nodePtyMemo) { try { nodePtyMemo = require('node-pty'); } catch {} }
  return nodePtyMemo;
}

function loadLocalPcModule() {
  if (!localPcModulePromise) {
    const { pathToFileURL } = require('node:url');
    // 桌面操控按平台取实现（platform/desktop-control.cjs）；这个平台没有就直接拒，不去 import 一个包里不存在的文件
    const impl = desktopControl.implFor();
    if (!impl.supported) return Promise.reject(new Error(impl.message));
    const file = path.join(deviceRuntimeRoot(), 'src', 'runtime', impl.file);
    localPcModulePromise = import(pathToFileURL(file).href);
    localPcModulePromise.catch(() => { localPcModulePromise = null; });
  }
  return localPcModulePromise;
}

function localPcAudit(action, source, ok, detail = '') {
  const line = JSON.stringify({
    ts: new Date().toISOString(), action, source, ok: !!ok,
    mode: configuredLocalPcMode(), detail: String(detail || '').slice(0, 300),
  });
  try {
    const file = path.join(LOG_DIR, 'local-pc-audit.log');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, line + '\n');
  } catch {}
}

function indicator() {
  if (!localPcIndicator) {
    localPcIndicator = createLocalPcIndicator({
      BrowserWindow, ipcMain, screen: require('electron').screen,
      preload: path.join(__dirname, 'preload.cjs'), log,
      // 调试截图用：设了就不做截图排除，执行层的截图里会拍到指示器
      captureVisible: process.env.BRIDGE_LOCALPC_INDICATOR_CAPTURE === '1',
    });
  }
  return localPcIndicator;
}

const SOURCE_NAMES = { claude: 'Claude', dimensio: 'dimensio', codex: 'Codex', gemini: 'Gemini', admin: 'bridge', rc: 'bridge' };
const localPcSourceName = (source) => SOURCE_NAMES[String(source || '').toLowerCase()] || String(source || 'Agent');
const clipText = (s, n) => { const a = [...String(s || '').replace(/\s+/g, ' ').trim()]; return a.length > n ? a.slice(0, n).join('') + '…' : a.join(''); };

// 状态条上的「正在做什么」：动作开始前先按动作名给一句，执行层的事件到了再换成更具体的（点了哪个控件、打了什么）
function localPcActionLabel(action, args = {}) {
  switch (action) {
    case 'screenshot': return t('查看屏幕');
    case 'zoom': return t('放大查看');
    case 'uia_tree': return t('读取界面');
    case 'windows': case 'active_window': case 'processes': case 'displays': case 'cursor': return t('查看窗口');
    case 'wait_for_window': return t('等待窗口「{name}」', { name: clipText(args.query, 16) });
    case 'click': return t('点击');
    case 'double_click': return t('双击');
    case 'triple_click': return t('三击');
    case 'right_click': return t('右键点击');
    case 'move': return t('移动指针');
    case 'scroll': return t('滚动');
    case 'drag': return t('拖拽');
    case 'type': return t('输入文字');
    case 'key': return t('按 {keys}', { keys: clipText(args.keys, 24) });
    case 'uia_action': return t('操作控件');
    case 'launch': return t('启动 {name}', { name: clipText(path.basename(String(args.file || '')), 24) });
    case 'focus_window': return t('切换窗口');
    case 'set_window': return t('调整窗口');
    case 'close_window': return t('关闭窗口');
    case 'wait': return t('等待');
    case 'batch': return t('连续执行 {n} 步', { n: Array.isArray(args.actions) ? args.actions.length : 0 });
    default: return '';
  }
}
const UIA_VERBS = { invoke: '点击', toggle: '切换', set_value: '填写', select: '选择', expand: '展开', collapse: '收起', focus: '聚焦', scroll_into_view: '滚动到' };
function localPcEventLabel(evt) {
  const cur = localPcCurrent?.action;
  switch (evt.evt) {
    case 'move': {
      if (evt.kind === 'scroll') return t('滚动');
      if (evt.kind === 'move') return '';
      const verb = evt.button === 'right' || cur === 'right_click' ? t('右键点击') : cur === 'double_click' ? t('双击') : cur === 'triple_click' ? t('三击') : t('点击');
      return evt.target ? t('{verb}「{name}」', { verb, name: clipText(evt.target, 18) }) : verb;
    }
    case 'type': return evt.password ? t('输入密码') : t('输入「{text}」', { text: clipText(evt.text, 18) });
    case 'key': return t('按 {keys}', { keys: (evt.keys || []).join(' + ') });
    case 'target': {
      const verb = t(UIA_VERBS[evt.action] || '操作');
      return evt.name ? t('{verb}「{name}」', { verb, name: clipText(evt.name, 18) }) : verb;
    }
    default: return '';
  }
}

function showLocalPcIndicator() {
  const mode = configuredLocalPcMode();
  if (mode === 'off') return;
  const name = localPcSourceName(localPcState.source);
  const shortcut = localPcStopShortcut();
  // 操作期间要过授权的（observe 档里被允许的控制级动作）也算在「正在操作」
  const acting = mode === 'control' || localPcState.acting;
  indicator().show({
    variant: 'local', mode: acting ? 'control' : 'observe', tag: name,
    overlay: Date.now() < (localPcState.desktopUntil || 0) || localPcInFlight > 0,
    title: acting ? t('{name} 正在操作电脑', { name }) : t('{name} 正在查看屏幕', { name }),
    stopLabel: t('停止'), stoppedLabel: t('已停止'), shortcut: shortcut || '',
    stopHint: (shortcut ? t('立即停止 agent 操作此电脑（{shortcut}）', { shortcut }) : t('立即停止 agent 操作此电脑'))
      + (localPcEscReady() ? t('；按 Esc 可中止当前步骤') : ''),
  });
}
function hideLocalPcIndicator() { localPcIndicator?.hide('local'); }
// Esc 叫停现在管不管用：选项开着，且执行层的钩子没有装失败
const localPcEscReady = () => localPcOptions().escStop && localPcHooks !== false;

// desktop＝这一步真在动桌面（runDesktopOp：看屏幕 / 鼠标键盘 / UIA）。全屏边缘微光与 Claude 指针只跟它走：
// 浏览器（Web Bridge / 内置）、文件、终端、端口转发只亮顶部状态条（留着停止键），不给整块屏幕描光圈。
function noteLocalPcAction(action, source, { acting = false, desktop = false } = {}) {
  const now = Date.now();
  if (!localPcState.lastAt || now - localPcState.lastAt > 30_000) localPcState.since = now;
  localPcState = {
    ...localPcState,
    ...(desktop ? { desktopUntil: now + 15_000 } : {}),
    mode: configuredLocalPcMode(),
    source: String(source || 'agent').slice(0, 40),
    lastAction: String(action || ''),
    lastAt: now,
    activeUntil: now + 15_000,
    active: true,
    acting: acting || localPcState.acting && now - (localPcState.actingAt || 0) < 15_000,
    ...(acting ? { actingAt: now } : {}),
  };
  // 每个动作都走到这里：广播与托盘合并着发（状态条 / 通知照旧当场）
  scheduleLocalPcState();
  if (localPcState.since !== localPcNotifiedSince) {
    localPcNotifiedSince = localPcState.since;
    try {
      if (Notification.isSupported()) {
        const source = localPcState.source || 'Agent';
        const shortcut = localPcStopShortcut();
        new Notification({
          title: t('{source} 已开始使用此电脑', { source: localPcSourceName(source) }),
          body: (shortcut
            ? t('屏幕顶部的状态栏显示 agent 的当前操作。可随时通过状态栏中的「停止」、系统托盘或快捷键 {shortcut} 停止。', { shortcut })
            : t('屏幕顶部的状态栏显示 agent 的当前操作。可随时通过状态栏中的「停止」或系统托盘停止。'))
            + (localPcEscReady() ? t('agent 操作时可按 Esc 中止。') : ''),
        }).show();
      }
    } catch {}
  }
  showLocalPcIndicator();
  if (!localPcBannerTimer) {
    localPcBannerTimer = setInterval(() => {
      if (!localPcPublicState().active && localPcInFlight === 0) {
        hideLocalPcIndicator();
        clearInterval(localPcBannerTimer);
        localPcBannerTimer = null;
        localPcState = { ...localPcState, acting: false };
        emitLocalPcState();
        refreshTray();
      }
    }, 3000);
    localPcBannerTimer.unref?.();
  }
}

async function requestLocalPcMode(mode) {
  const next = normalizeLocalPcMode(mode);
  if (next === configuredLocalPcMode()) return localPcPublicState();
  if (next === 'control') {
    const shortcut = localPcStopShortcut();
    const result = await dialog.showMessageBox(win && win.isVisible() ? win : undefined, {
      type: 'warning',
      title: t('允许 agent 直接操作此电脑？'),
      message: t('Claude 等 agent 将可在不经确认的情况下查看屏幕、通过鼠标和键盘操作其他应用、在此电脑上执行命令及读写文件。'),
      detail: shortcut
        ? t('此为高权限档位，请仅在确定允许 agent 操作整台电脑时开启。也可选择「观察」档位，agent 执行操作前将请求确认。操作期间屏幕顶部始终显示状态栏，可随时通过状态栏、系统托盘或快捷键 {shortcut} 停止。', { shortcut })
        : t('此为高权限档位，请仅在确定允许 agent 操作整台电脑时开启。也可选择「观察」档位，agent 执行操作前将请求确认。操作期间屏幕顶部始终显示状态栏，可随时通过状态栏或系统托盘停止。'),
      buttons: [t('允许'), t('取消')],
      defaultId: 1,
      cancelId: 1,
    });
    if (result.response !== 0) return localPcPublicState();
  }
  persistLocalPcMode(next);
  return localPcPublicState();
}

// 急停：档位落到关闭（设备通道随之断开，服务端看到离线），正在跑的桌面动作在执行层里当场中止。
function stopLocalPc() {
  persistLocalPcMode('off');
  localPcAudit('emergency_stop', 'user', true);
  return localPcPublicState();
}

/**
 * 在这台电脑上执行一个桌面动作（看屏幕 / 鼠标键盘 / UI Automation）。权限已由设备服务按档位与授权弹窗判过；
 * 这里负责状态条、执行层事件、急停竞态与审计。
 */
async function runDesktopOp(action, args, who = {}) {
  const source = String(who.by || 'agent').slice(0, 40);
  const grantVersion = localPcGrantVersion;
  if (configuredLocalPcMode() === 'off') throw new Error(t('此电脑已关闭 agent 操作权限'));
  const mod = await loadLocalPcModule();
  // 读界面类动作要 bridge 自己界面的无障碍树：按需打开（首次会等 Chromium 建好树，约 400ms）。
  // 放在下面那次复核之前：这段等待里用户同样可能急停。
  if (AX_ACTIONS.has(action)) await ensureAccessibility();
  // 档位可能在执行模块加载 / 等无障碍树期间被撤销（急停）：开始前再核一次，别让急停被竞态成新起一个桌面宿主。
  if (grantVersion !== localPcGrantVersion || configuredLocalPcMode() === 'off') {
    syncLocalPcAccessibility();   // 刚为这一步打开的无障碍树随档位一起收掉
    localPcAudit(action, source, false, t('权限已在操作开始前撤销'));
    throw new Error(t('此电脑的 agent 权限已在操作开始前撤销'));
  }
  const acting = !OBSERVE_LOCAL_PC_ACTIONS.has(action);
  noteLocalPcAction(action, source, { acting, desktop: true });
  const callArgs = { ...(args || {}) };
  indicator().setAction(localPcActionLabel(action, callArgs));
  // 执行层的实时事件 → 覆盖层（Claude 的指针、点击涟漪、输入气泡…）+ 状态条上更具体的一句
  if (mod.setDesktopObserver && !mod.__bridgeObserved) {
    mod.__bridgeObserved = true;
    mod.setDesktopObserver((evt) => {
      try {
        // 用户按了 Esc：执行层已经停手，这里把话写在状态条上、记进审计
        if (evt.evt === 'stopped') {
          localPcAudit('esc_stop', 'user', true);
          localPcIndicator?.setAction(t('已通过 Esc 中止'));
          return;
        }
        const label = localPcEventLabel(evt);
        localPcIndicator?.event(evt, label);
        if (label) localPcIndicator?.setAction(label);
      } catch {}
    });
  }
  // 这台电脑的可选项交给执行层：指针默认怎么投递、Esc 叫停开没开；「按应用授权」只在「控制」档下起作用
  //（「观察」档里要动手的每一步本来就先弹窗问过了）
  const options = localPcOptions();
  callArgs._policy = { scope: options.scope, pointer: options.pointer, escStop: options.escStop };
  if (options.scope === 'apps' && configuredLocalPcMode() === 'control') {
    callArgs._authorizeApp = (app, act) => authorizeLocalPcApp(app, act, who);
  }
  // 状态条的位置交给执行层：点击若会落在上面（它常驻顶部、停止键就在里面）就拒绝并说明
  const g = indicator().guard();
  if (g) { callArgs._bannerRect = g.rect; callArgs._bannerHwnd = g.hwnd; }
  localPcInFlight++;
  localPcCurrent = { action, args: callArgs };
  try {
    const result = await mod.desktopOp(action, callArgs);
    localPcAudit(action, source, true);
    return result;
  } catch (error) {
    localPcAudit(action, source, false, error.message);
    throw error;
  } finally {
    localPcInFlight = Math.max(0, localPcInFlight - 1); localPcCurrent = null;
    // 钩子装没装上要等执行层第一次动手才知道：变了就告诉设置页（Esc 叫停那一行据此说明）
    try {
      const hooks = mod.desktopCaps ? mod.desktopCaps().hooks : null;
      if (hooks !== null && hooks !== localPcHooks) { localPcHooks = hooks; scheduleLocalPcState(); }
    } catch {}
  }
}

// ── 设备：登记、令牌、设备通道 ───────────────────────────────────────────

// 本机指纹：与服务端 runtime/devices.mjs 的 serverMachineId 同一算法（sha256('bridge-machine:' + MachineGuid) 前 32 位），
// 服务端据此认出「这台设备就是我自己所在的机器」。
let machineIdMemo = null;
function machineId() {
  if (machineIdMemo !== null) return machineIdMemo;
  let raw = platformLayout.machineGuid({
    exec: (file, args) => execFileSync(file, args, { encoding: 'utf8', timeout: 3000, windowsHide: true }),
    readFile: (file) => fs.readFileSync(file, 'utf8'),
  });
  if (!raw) raw = 'host:' + os.hostname();
  machineIdMemo = require('node:crypto').createHash('sha256').update('bridge-machine:' + raw.trim().toLowerCase()).digest('hex').slice(0, 32);
  return machineIdMemo;
}

const deviceEncrypt = (text) => { const { safeStorage } = require('electron'); return safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(text) : Buffer.from(text, 'utf8'); };
const deviceDecrypt = (buf) => { const { safeStorage } = require('electron'); return safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : buf.toString('utf8'); };

// 按服务器 origin 记住解出来的设备记录：device.json 只有本进程在写（登记 / 吊销后忘掉），写的地方当场作废。
// 以前每次调用都现读盘 + safeStorage 解密，而它在热路径上——preload 的同步 connection:sync、设备通道的每次状态广播（R2/T4）。
let deviceLinkMemo = null;   // { origin, link }
function deviceLink() {
  const origin = serverOrigin();
  if (!origin) return null;
  if (deviceLinkMemo && deviceLinkMemo.origin === origin) return deviceLinkMemo.link;
  const rec = serverLink.readDevice(CLIENT_HOME, origin, deviceDecrypt);
  const link = rec ? { origin, token: rec.token, deviceId: rec.deviceId, owner: rec.owner, name: rec.name } : null;
  // safeStorage 要 app ready 后才可用：之前读到的不记
  if (app.isReady()) deviceLinkMemo = { origin, link };
  return link;
}
// preload 的同步 connection:sync 只要设备 id：不解密令牌（主进程同步 IPC 里别碰 safeStorage），同样按 origin 记住。
// 设备通道已经解过的（deviceLinkMemo）直接用它的，口径一致。
let deviceIdMemo = null;     // { origin, id }
function deviceIdFor(origin) {
  if (!origin) return '';
  if (deviceLinkMemo && deviceLinkMemo.origin === origin) return deviceLinkMemo.link ? deviceLinkMemo.link.deviceId : '';
  if (deviceIdMemo && deviceIdMemo.origin === origin) return deviceIdMemo.id;
  const id = serverLink.readDeviceId(CLIENT_HOME, origin);
  deviceIdMemo = { origin, id };
  return id;
}
const forgetDeviceLink = () => { deviceLinkMemo = null; deviceIdMemo = null; };

// 主窗口的会话问服务端「我是谁」：登录了才登记设备，设备归到这个账号名下。
// 网页报过它当前的登录令牌（device-owner.cjs）就带上它（服务端 Bearer 先于 cookie，和网页认的是同一个号）；
// 没报过 / 那张令牌已失效才只看 cookie。
async function whoAmI(origin) {
  const ses = (win && !win.isDestroyed()) ? win.webContents.session : session.defaultSession;
  const ask = async (token) => {
    const headers = token ? { Authorization: 'Bearer ' + token } : {};
    const res = await ses.fetch(origin + '/api/auth', { credentials: 'include', cache: 'no-store', headers, signal: AbortSignal.timeout(8000) });
    return { res, headers };
  };
  try {
    const token = pageAuth.tokenFor(origin);
    let { res, headers } = await ask(token);
    if (res.status === 401 && token) { pageAuth.drop(origin, token); ({ res, headers } = await ask('')); }
    if (!res.ok) return null;
    const me = await res.json();
    const via = pageAuth.reported(origin) ? 'page' : 'cookie';
    if (me.kind === 'admin') return { owner: 'admin', ses, headers, via };
    // 新服务端回 key（owner 键 'u:<账号 id>'，改登录名不变）；老服务端没有，照旧按用户名拼
    if (me.kind === 'user' && me.user) return { owner: typeof me.key === 'string' && me.key ? me.key : 'u:' + me.user, ses, headers, via };
  } catch { /* 服务端没起来 / 网络不通：下次再说 */ }
  return null;
}

/**
 * 确保这台电脑在当前服务端上登记为设备、令牌归当前登录的账号。没登录就什么都不做（登录后网页会调 device.refresh）。
 * force：令牌被吊销 / 换了账号时重新登记。fromPage：网页刚报过它的账号（登录 / 切换 / 启动），按它定归属。
 * cookieSwitch：只有 cookie 说换了人、等了一阵网页也没报（老服务端的网页）——按 cookie 换。
 */
async function ensureDeviceRegistered(opts = {}) {
  // 网页刚报了账号、而后台正按旧身份跑着一次：等它跑完再按新的来一遍，别被那次的结果顶掉
  if (deviceRegBusy) return opts.fromPage ? deviceRegBusy.catch(() => null).then(() => ensureDeviceRegistered(opts)) : deviceRegBusy;
  const { force = false, fromPage = false, cookieSwitch = false } = opts;
  deviceRegBusy = (async () => {
    deviceRegRefusal = null;
    const origin = serverOrigin();
    if (!origin || !serverHas('devices')) return null;   // 服务端没有设备通道（Muse 现行版等）
    const me = await whoAmI(origin);
    if (!me) return null;
    const have = deviceLink();
    const decision = decideRegistration({ have, me, force, fromPage, cookieSwitch });
    if (decision !== 'register') {
      if (decision === 'defer') deferCookieOwnerSwitch(origin, have, me);
      deviceAgent?.start();
      return have;
    }
    if (have && have.owner !== me.owner) log(`[device] 当前账号换成了 ${me.owner}（原先归 ${have.owner}）：改登记到这个账号`);
    const body = { name: os.hostname(), platform: process.platform, hostname: os.hostname(), machineId: machineId() };
    let res;
    try {
      res = await me.ses.fetch(origin + '/api/devices/register', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json', ...me.headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      });
    } catch (error) { log('[device] 登记失败：' + error.message); return null; }
    if (res.status === 404) { log('[device] 这台服务端还不支持设备（旧版 bridge），跳过登记'); return null; }
    // 409 = 这台电脑在这次登录之后被吊销过：重新登录前不再自动登记（S2-4），页面重新加载（比如重新登录后）或托盘里点一下再试
    if (res.status === 409) {
      const j = await res.json().catch(() => null);
      holdDeviceReg(origin);
      deviceRegRefusal = { reason: 'revoked', message: String(j?.error || '此电脑已被吊销，请重新登录后再登记') };
      log('[device] 登记被拒：这台电脑已被吊销，重新登录后才能再登记');
      return null;
    }
    if (!res.ok) { log('[device] 登记被拒：HTTP ' + res.status); return null; }
    const j = await res.json().catch(() => null);
    if (!j || !j.token || !j.device?.id) return null;
    serverLink.writeDevice(CLIENT_HOME, origin, { deviceId: j.device.id, owner: me.owner, name: j.device.name, token: j.token }, deviceEncrypt);
    forgetDeviceLink();
    log(`[device] 已登记为 ${j.device.name}（${j.device.id}，归 ${me.owner}）`);
    // 这台电脑改登记到另一个账号：原账号的自动挂载与 NAS 凭据不留给新账号（令牌换了，新账号会自己取清单）
    if (have && have.owner !== me.owner) macMapping.revoke().catch((error) => log('[mac-mapping] 换账号后清理自动挂载失败：' + error.message));
    deviceAgent?.restart();
    emitLocalPcState();
    return deviceLink();
  })().finally(() => { deviceRegBusy = null; });
  return deviceRegBusy;
}

// 只有 cookie 说换了人（开机 / 页面刚载好、网页还没报它的账号）：先照旧连着，15 秒后网页还没报过就按 cookie 换。
let cookieSwitchTimer = null;
function deferCookieOwnerSwitch(origin, have, me) {
  if (cookieSwitchTimer) return;
  log(`[device] cookie 里是 ${me.owner}、登记归 ${have.owner}：先等网页报它当前的账号`);
  cookieSwitchTimer = setTimeout(() => {
    cookieSwitchTimer = null;
    if (serverOrigin() !== origin || pageAuth.reported(origin)) return;
    ensureDeviceRegistered({ cookieSwitch: true }).catch(() => {});
  }, 15_000);
  cookieSwitchTimer.unref?.();
}

// 网页报它当前的账号（登录 / 切换后 device.refresh，启动后 device.sync）：记下令牌，按它核对归属。
// 老网页调 refresh 不带参数：不记，按 cookie 认（旧行为）。
function noteDevicePage(payload) {
  if (payload && typeof payload === 'object' && 'token' in payload) pageAuth.note(serverOrigin(), payload.token);
}

// 没登记上（还没登录 / 服务端没起来）就隔一分钟再试；登记上了就停。
function startDeviceRegistration() {
  ensureDeviceRegistered().catch(() => {});
  if (deviceRegTimer) return;
  deviceRegTimer = setInterval(() => {
    const link = deviceLink();
    if (link) { deviceAgent?.start(); return; }
    // 被吊销了：别每分钟去撞，10 分钟试一次（重新登录过的话这次就登记上了）
    if (deviceRegHold && deviceRegHold === serverOrigin() && Date.now() - deviceRegHoldAt < DEVICE_REG_HOLD_RETRY_MS) return;
    ensureDeviceRegistered().catch(() => {});
  }, 60_000);
  deviceRegTimer.unref?.();
}

// observe 档里遇到要动手的一步：弹窗问人。对标官方的逐次授权——「本会话允许」一小时内同一会话不再问。
async function askDeviceConsent({ label, who }) {
  const name = localPcSourceName(who.by);
  const parent = win && !win.isDestroyed() && win.isVisible() ? win : undefined;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90_000);
  try {
    const r = await dialog.showMessageBox(parent, {
      type: 'question',
      title: t('{name} 请求操作此电脑', { name }),
      message: t('{name} 请求在此电脑上{label}，是否允许？', { name, label }),
      detail: (who.title ? t('来自会话「{title}」。', { title: who.title }) + '\n' : '')
        + t('「本会话允许」：此会话 1 小时内的同类请求不再询问。「始终允许」：将此电脑切换为「控制」档位。拒绝后，agent 将收到拒绝说明。'),
      buttons: [t('本会话允许'), t('始终允许'), t('拒绝')],
      defaultId: 2,
      cancelId: 2,
      noLink: true,
      signal: ctrl.signal,
    });
    const answer = r.response === 0 ? 'session' : r.response === 1 ? 'always' : 'deny';
    localPcAudit('consent', who.by, answer !== 'deny', `${answer} · ${label}`);
    return answer;
  } catch {
    return 'deny';
  } finally { clearTimeout(timer); }
}

function createDevice() {
  const { net } = require('electron');
  const { createDeviceAgent } = require('./device-agent.cjs');
  deviceAgent = createDeviceAgent({
    log,
    fetch: (url, init) => net.fetch(url, init),
    getLink: deviceLink,
    getTier: configuredLocalPcMode,
    setTier: (mode) => persistLocalPcMode(mode),
    clientInfo: () => ({ version: currentVersion().version, machineId: machineId() }),
    runDesktop: (action, args, who) => runDesktopOp(action, args, who),
    runBrowser: (args, who) => runDeviceBrowser(args, who),
    listBrowsers: (args) => listDeviceBrowsers(args),
    consent: askDeviceConsent,
    trash: (p) => shell.trashItem(p),
    spawnPty: loadNodePty() ? (file, args, opts) => {
      try { return loadNodePty().spawn(file, args, opts); } catch (error) { throw platformPty.explainSpawnError(error, nodePtyDir); }
    } : undefined,
    update: macShell.selfUpdates() ? () => remoteUpdate() : undefined,   // macOS 只能手动换新版：能力表里如实报「不支持远程更新」
    // 设备通道每条 op 都会报一次状态（分块的端口转发 / 读写文件已在 device-agent 里节流到 1 秒一次）：合并着发
    onState: () => scheduleLocalPcState(),
    onActivity: (who, label) => { noteLocalPcAction('device', who.by, { acting: true }); indicator().setAction(clipText(label, 40)); },
    onRevoked: () => {
      // 令牌不算数了：先问服务端为什么（新服务端的 401 带 reason，S2-4），再忘掉它。
      //   revoked（这台电脑被吊销 / 删除）→ 不马上登记回来，缓一缓（见 deviceRegHold：10 分钟一试，重新登录 / 刷新页面即解开）；
      //   account（账号停用 / 删除）→ 不马上登记，交给每分钟的定时器（账号恢复后自己登记回来）；
      //   unknown（不认识，比如服务端数据换过）、signed-out（那次登录已退出 / 过期，或升级前登记的要重新绑一次登录）、
      //   老服务端没有 reason → 5 秒后重新登记（没登录的话 whoAmI 拿不到身份，什么都不做；之后由定时器 / 页面加载再登记）。
      const origin = serverOrigin();
      const stale = deviceLink();
      (async () => {
        let reason = '';
        if (origin && stale && stale.token) {
          try {
            const r = await net.fetch(origin + '/api/device/whoami', { headers: { Authorization: 'Bearer ' + stale.token }, signal: AbortSignal.timeout(8000) });
            if (r.status === 401) reason = String((await r.json().catch(() => null))?.reason || '');
          } catch { /* 问不到就按老规矩 */ }
        }
        if (origin) serverLink.forgetDevice(CLIENT_HOME, origin);
        forgetDeviceLink();
        emitLocalPcState();   // 设备 id 变成空：网页（preload 缓存）跟着更新
        if (reason === 'revoked') {
          holdDeviceReg(origin);
          log('[device] 这台电脑在服务端被吊销了：先不自动登记，重新登录后会恢复');
          return;
        }
        // 账号停用 / 删除：不必马上重登（登不上），也不缓——重新启用后每分钟的定时器自己登记回来
        if (reason === 'account') { log('[device] 所属账号已停用或删除：等账号恢复后再登记'); return; }
        setTimeout(() => ensureDeviceRegistered({ force: true }).catch(() => {}), 5000);
      })();
    },
  });
}

// 服务端的设备工具请求更新这台电脑的客户端（op client.update）：确有新版才下，下完装、装完由小助手把壳拉起来再连回来（S1-5）。
// 这台电脑托管着本机服务端时只走「空闲时更新 + 自动回来」（不打断任何人的对话）；用临时地址时直接拒绝——服务端一重启
// 快速隧道就换地址，发起更新的人在外面就再也连不回来（update-gate.cjs 的 remoteDecision）。
let remoteUpdateBusy = false;
let updateSettling = false;   // 上次的安装器可能还在跑，等它的回执（见 reconcileInstall）
// 更新是不是正忙着：只认本进程内存里的标记，不认落盘的 updateState.state（见 update-gate.cjs 的 updateBusy）
function updateBusyNow({ remoteBusy = false } = {}) {
  return updateGate.updateBusy({ downloading: downloadFlight.active, remoteBusy, pendingInstall, installLaunching, settling: updateSettling, state: updateState.state });
}
async function remoteUpdate() {
  if (!macShell.selfUpdates()) return { status: 'unsupported', reason: macShell.remoteUpdateRefusal() };
  if (isAttach()) return { status: 'unsupported', reason: t('此客户端连接的是本机工程，随工程一并更新') };
  // 已在下载 / 等对话跑完 / 交接安装：回原因（控制台原样显示，别只剩一个英文 busy）
  const busyReply = () => {
    const busy = updateBusyNow({ remoteBusy: remoteUpdateBusy });
    return busy && { status: 'busy', reason: busy === 'waiting' ? updateGate.ut('该电脑已在等待对话完成后安装更新') : updateGate.ut('该电脑正在下载或安装更新') };
  };
  const busy = busyReply();
  if (busy) return busy;
  const decision = updateGate.remoteDecision({ hosting: hostsLocalServer(), temporary: publicAddr.kind === 'temporary' });
  if (decision.action === 'refuse') {
    log('[remote-update] 拒绝：托管着本机服务端且用的是临时地址');
    return { status: 'refused', reason: decision.reason };
  }
  const checked = await checkUpdate();
  if (!checked.available) return { status: 'latest', current: checked.current.version, latest: checked.latest.version };
  // 查版本的工夫里别处可能已经开始下载 / 安装
  const busySince = busyReply();
  if (busySince) return busySince;
  remoteUpdateBusy = true;
  (async () => {
    try {
      const st = updateState.state === 'ready' && updateState.version === checked.latest.version && installReady() ? updateState : await downloadUpdate();
      if (st.state === 'ready') await installUpdate({ mode: decision.action === 'idle' ? 'idle' : 'now', source: 'remote' });
    } catch (error) { log('[remote-update] 失败：' + (error.stack || error.message)); }
    finally { remoteUpdateBusy = false; }
  })();
  return { status: 'downloading', current: checked.current.version, latest: checked.latest.version, idle: decision.action === 'idle' };
}

// 工作空间根与授权位置表都按 2 秒记忆：文件事件、bridge-workspace:// 每张缩略图都要解析一次根，
// 以前每次都同步读 config.json / workspaces.json（外加逐个 statSync 位置根），风暴里全压在主线程上（T2）。
const WORKSPACE_ROOT_MEMO_MS = 2000;
let primaryRootMemo = null;      // { at, root }
let locationsMemo = null;        // { at, list }
function forgetPrimaryRoot() { primaryRootMemo = null; }

function primaryWorkspaceRoot() {
  const now = Date.now();
  if (primaryRootMemo && now - primaryRootMemo.at < WORKSPACE_ROOT_MEMO_MS) return primaryRootMemo.root;
  // 服务端在这台电脑上（本机服务端 / 本机工程）：工作空间是它 config.json 的 vaultPath；连远端时是本机自己的工作区目录。
  const fallback = isServerRole()
    ? (serverConfig().vaultPath || path.join(os.homedir(), 'bridge-vault'))
    : (clientConfig().workspace || path.join(os.homedir(), 'bridge-workspace'));
  const root = path.resolve(process.env.BRIDGE_CLIENT_WORKSPACE || fallback);
  const prev = primaryRootSeen;
  primaryRootMemo = { at: now, root };
  primaryRootSeen = root;
  if (prev && prev !== root) resetPrimaryWorkspace(prev, root);
  return root;
}

// primary 的监听 / 列表缓存 / 索引都按位置 id 记，不按路径：根一换（首次配置向导写 vaultPath、改连服务端、
// 手改 config.json），旧的递归监听还挂在老目录上——workspaceCacheTrusted 照样认缓存，新目录的事件却永远收不到，
// 列表就停在某次列目录时的样子（Claude 新写的文件不显示，另添一个指向同一目录的位置反而看得到）。
// 所以根一变就把 primary 的这些状态整个拆掉，下次列目录按新根现挂监听、现读盘。
let primaryRootSeen = '';
function resetPrimaryWorkspace(from, to) {
  log(`[workspace] primary root changed: ${from} -> ${to}`);
  try { workspaceWatchers.get('primary')?.close(); } catch {}
  workspaceWatchers.delete('primary');
  const retry = workspaceWatchRetries.get('primary');
  if (retry) clearTimeout(retry);
  workspaceWatchRetries.delete('primary');
  workspaceWatchFailures.delete('primary');
  releaseWorkspaceWatches('primary', { close: true });
  workspaceIndexes.delete('primary');
  for (const key of [...workspaceEventQueue.keys()]) if (key.startsWith('primary\0')) workspaceEventQueue.delete(key);
  workspaceQueueOverflow.delete('primary');
  const dirs = new Set(['']);
  for (const key of [...workspaceCache.keys()]) {
    if (!key.startsWith('primary:')) continue;
    dirs.add(key.slice('primary:'.length));
    workspaceCache.delete(key);
  }
  // 开着的面板按 resync 重列（同 resyncWorkspaceLocation 的广播形状）；描述文件里的根也跟着换
  const at = Date.now();
  for (const dir of dirs) broadcast('workspace:changed', { locationId: 'primary', type: 'resync', path: dir, dir, at });
  writeWorkspaceDescriptor();
}

function storedWorkspaceLocations() {
  const now = Date.now();
  if (locationsMemo && now - locationsMemo.at < WORKSPACE_ROOT_MEMO_MS) return locationsMemo.list.map((item) => ({ ...item }));
  const list = readWorkspaceLocations();
  locationsMemo = { at: now, list };
  return list.map((item) => ({ ...item }));
}

function readWorkspaceLocations() {
  const raw = loadJson(WORKSPACE_LOCATIONS_PATH, { locations: [] });
  const seen = new Set();
  return (Array.isArray(raw.locations) ? raw.locations : []).filter((item) => {
    const id = String(item?.id || '');
    const root = path.resolve(String(item?.path || ''));
    if (!/^loc-[a-f0-9]{16}$/.test(id) || id !== locationIdForPath(root) || seen.has(id)) return false;
    try { if (!fs.statSync(root).isDirectory()) return false; } catch { return false; }
    seen.add(id);
    item.id = id; item.path = root;
    return true;
  });
}

function writeWorkspaceLocations(locations) {
  fs.mkdirSync(path.dirname(WORKSPACE_LOCATIONS_PATH), { recursive: true });
  const tmp = WORKSPACE_LOCATIONS_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ locations }, null, 2));
  fs.renameSync(tmp, WORKSPACE_LOCATIONS_PATH);
  locationsMemo = null;
  writeWorkspaceDescriptor();
}

function listWorkspaceLocations() {
  const primary = primaryWorkspaceRoot();
  const extra = storedWorkspaceLocations()
    .filter((item) => path.resolve(item.path) !== primary)
    .sort((a, b) => Number(b.lastOpenedAt || 0) - Number(a.lastOpenedAt || 0))
    .map((item) => ({ id: item.id, name: item.name || path.basename(item.path) || item.path, path: item.path, removable: true, lastOpenedAt: item.lastOpenedAt || 0 }));
  return [{ id: 'primary', name: path.basename(primary) || primary, path: primary, removable: false, lastOpenedAt: 0 }, ...extra];
}

function publicWorkspaceLocations() {
  return listWorkspaceLocations().map(({ path: _path, ...item }) => item);
}

function workspaceRootFor(locationId = 'primary') {
  const id = String(locationId || 'primary');
  if (id === 'primary') return primaryWorkspaceRoot();
  const hit = storedWorkspaceLocations().find((item) => item.id === id);
  if (!hit) throw new Error(t('工作空间位置未获授权'));
  return hit.path;
}

function resolveWorkspace(rel = '', locationId = 'primary', options = {}) {
  return { ...resolveUnderRoot(workspaceRootFor(locationId), rel, options), locationId: String(locationId || 'primary') };
}

async function assertWorkspacePath(hit, { allowMissingLeaf = false, allowSymlinkLeaf = false } = {}) {
  const realRoot = await fsp.realpath(hit.root).catch(() => hit.root);
  let check = hit.target;
  if (allowSymlinkLeaf) {
    try { if ((await fsp.lstat(check)).isSymbolicLink()) check = path.dirname(check); } catch {}
  }
  if (allowMissingLeaf && !fs.existsSync(check)) check = path.dirname(check);
  const realTarget = await fsp.realpath(check).catch(() => check);
  if (!isInside(realRoot, realTarget)) throw new Error(t('链接目标位于工作空间之外'));
  return hit;
}

const workspaceCacheKey = (locationId, rel) => `${locationId || 'primary'}:${rel || ''}`;
// 递归索引跳过的重目录（性能取舍，不是可见性取舍）：.git 动辄上万个小文件，
// 会把 100k 的访问预算一口吃光。直接列目录时它照常显示、照常进得去。
// 按路径的那部分（.claude/worktrees、.venv、__pycache__…）见 workspace-paths.cjs 的 isNoisyWorkspacePath，监听与索引共用。
const workspaceIndexSkip = new Set(['node_modules', '.git', '$RECYCLE.BIN', 'System Volume Information']);
const WORKSPACE_INDEX_LIMIT = 100_000;
const parentRel = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');

async function workspaceItem(root, target, name = path.basename(target)) {
  const lst = await fsp.lstat(target);
  let stat = lst;
  let linkType = '';
  let linkTarget = '';
  if (lst.isSymbolicLink()) {
    try {
      linkTarget = await fsp.readlink(target);
      const realRoot = await fsp.realpath(root).catch(() => root);
      const realTarget = await fsp.realpath(target);
      if (!isInside(realRoot, realTarget)) {
        linkType = 'external-link';
      } else {
        stat = await fsp.stat(target);
        linkType = stat.isDirectory() ? 'junction-or-directory-link' : 'symbolic-link';
      }
    } catch { linkType = 'broken-link'; }
  }
  return {
    name,
    isDir: stat.isDirectory(),
    size: stat.size,
    mtime: stat.mtimeMs,
    ctime: stat.ctimeMs,
    linkType,
    linkTarget,
    rel: path.relative(root, target).split(path.sep).join('/'),
  };
}

// 「有人看过」的目录：界面真正列过的（workspace:list），不含预热与事件触发的重列。文件事件据此决定
// 噪声目录里的变化要不要上报、重列哪些目录、大面积变动时并到哪一层（见 flushWorkspaceEvents）。
const WORKSPACE_VIEWED_MAX = 64;
const workspaceViewed = new Map();   // cacheKey → 最后一次列的时间（插入序 = LRU）
function markWorkspaceViewed(key) {
  workspaceViewed.delete(key);
  workspaceViewed.set(key, Date.now());
  while (workspaceViewed.size > WORKSPACE_VIEWED_MAX) workspaceViewed.delete(workspaceViewed.keys().next().value);
}
const isWorkspaceViewed = (locationId, dir) => workspaceViewed.has(workspaceCacheKey(locationId, dir));

// watch=false：预热 / 事件触发的重列不登记监听、也不算「有人看过」（盘符根这类位置只给正在看的目录挂非递归监听，
// 见 ensureWorkspaceWatch）。
async function listWorkspace(input = '', fresh = false, { watch = true } = {}) {
  const payload = typeof input === 'object' && input ? input : { rel: input };
  const locationId = String(payload.locationId || 'primary');
  const hit = resolveWorkspace(payload.rel || '', locationId);
  await assertWorkspacePath(hit);
  const key = workspaceCacheKey(locationId, hit.rel);
  if (watch) markWorkspaceViewed(key);
  // 列表缓存只靠文件事件作废，所以只有「事件收得到」的缓存才可信：递归监听的位置整棵树都收得到；
  // 其余位置只有挂着非递归监听的那几个目录收得到——监听被 LRU 挤掉 / 收掉 / 从没挂过（预热）的，当没缓存重列。
  if (!fresh && workspaceCache.has(key) && workspaceCacheTrusted(locationId, hit.rel)) {
    if (watch) ensureWorkspaceWatch(locationId, hit.rel).catch(() => {});
    return getLru(workspaceCache, key);
  }
  let entries;
  try { entries = await fsp.readdir(hit.target, { withFileTypes: true }); }
  catch (error) {
    if (!hit.rel && error.code === 'ENOENT' && locationId === 'primary') {
      await fsp.mkdir(hit.root, { recursive: true });
      entries = [];
    } else throw error;
  }
  // 点开头的目录/文件照常显示：Windows 资源管理器本来就显示 .gam 这类名字
  // （它的「隐藏」是文件属性、不是名字里的点），工作空间没理由比它少给。
  const visibleEntries = entries;
  const visible = visibleEntries.slice(0, 2000);
  const items = (await Promise.all(visible.map(async (entry) => {
    try { return await workspaceItem(hit.root, path.join(hit.target, entry.name), entry.name); }
    catch { return null; }
  }))).filter(Boolean);
  items.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name, 'zh-CN'));
  const result = { path: hit.rel, locationId, items, truncated: visibleEntries.length > visible.length, native: true };
  // 读盘期间 primary 的根换了（resetPrimaryWorkspace）：这份是老目录的，别写进缓存冒充新根
  if (locationId !== 'primary' || hit.root === primaryWorkspaceRoot()) setLru(workspaceCache, key, result, WORKSPACE_CACHE_MAX);
  if (!hit.rel && locationId !== 'primary') {
    const locations = storedWorkspaceLocations();
    const current = locations.find((item) => item.id === locationId);
    if (current && Date.now() - Number(current.lastOpenedAt || 0) > 30_000) {
      current.lastOpenedAt = Date.now();
      try { writeWorkspaceLocations(locations); } catch {}
    }
  }
  if (watch) ensureWorkspaceWatch(locationId, hit.rel).catch(() => {});
  return result;
}

function writeWorkspaceDescriptor() {
  try {
    fs.mkdirSync(path.dirname(WORKSPACE_DESCRIPTOR_PATH), { recursive: true });
    fs.writeFileSync(WORKSPACE_DESCRIPTOR_PATH, JSON.stringify({
      version: 1,
      pid: process.pid,
      // 事件日志按批写（每 200ms 至多一次 append，噪声路径不记），格式不变：一行一个 { locationId, type, path, dir, at }
      eventLog: WORKSPACE_EVENTS_PATH,
      locations: listWorkspaceLocations().map(({ id, name, path: root }) => ({ id, name, root })),
      updatedAt: Date.now(),
    }, null, 2));
  } catch (error) { log('[workspace] descriptor write failed: ' + error.message); }
}

// ── 文件变化：先攒批、去噪，再统一处理（10-21 回归 T2）──────────────────────────────
// 以前每个 fs.watch 事件都在主线程上同步做：读 config.json 解析根、展开两万个目录大小缓存键、
// mkdir/exists/stat/append 写事件日志（约 4ms/个），再无差别重列目录、整库重建索引。整库递归监听 +
// NTFS「最后访问时间」（agent 读文件也出 change 事件）+ 库里 25 个 worktree，一秒上百个事件就把主进程打到 120%。
// 现在：
//   · 事件只进队列（同一路径合并，rename 优先），200ms flush 一次，flush 同时只跑一个；
//   · 噪声路径（.git / node_modules / .claude/worktrees …，见 isNoisyWorkspacePath）只给文件夹大小作废，
//     不重列、不进索引、不广播——除非有人正开着那个目录看；
//   · 普通路径的 change 事件先异步 lstat，与索引 / 列表缓存里的 mtime+大小比，没变就是「只动了访问时间」，丢掉
//    （与服务端 watcher 的「fs event without mtime change — not published」同口径）；
//   · 每批每个目录只广播一条（形状不变：{ locationId, type, path, dir, at }，前端只认 locationId 与 dir），
//     目录太多时并到最近的「有人看过的」祖先目录（界面真正列过的，见 markWorkspaceViewed）；只重列有人看过的目录。
// own=true：本进程自己做的改动（新建 / 写入 / 改名…）——列表缓存当场作废，调用方紧接着列目录就是新的。
const WORKSPACE_EVENT_FLUSH_MS = 200;
const WORKSPACE_EVENT_QUEUE_MAX = 20_000;      // 积压超过这么多（风暴 + flush 跟不上）：丢掉明细，整个位置按 resync 处理
const WORKSPACE_BROADCAST_MAX = 32;            // 一批里超过这么多个目录：并到最近的被看过的祖先
const WORKSPACE_EVENT_LOG_MAX = 5 * 1024 * 1024;
const workspaceEventQueue = new Map();         // `${locationId}\0${rel}` → { locationId, rel, type, own }
const workspaceQueueOverflow = new Set();      // 积压溢出的位置
let workspaceEventTimer = null;
let workspaceEventFlushing = false;
let workspaceEventLogChecks = 0;

function publishWorkspaceChange(locationId, eventType, filename, { own = false } = {}) {
  const rel = String(filename || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  const type = eventType === 'rename' ? 'rename' : 'change';
  if (own) {
    workspaceCache.delete(workspaceCacheKey(locationId, parentRel(rel)));
    workspaceCache.delete(workspaceCacheKey(locationId, rel));
  }
  if (workspaceQueueOverflow.has(locationId)) return;
  const key = `${locationId}\0${rel}`;
  const prev = workspaceEventQueue.get(key);
  if (!prev) workspaceEventQueue.set(key, { locationId, rel, type, own });
  else {
    if (type === 'rename') prev.type = 'rename';
    if (own) prev.own = true;
  }
  if (workspaceEventQueue.size > WORKSPACE_EVENT_QUEUE_MAX) {
    workspaceQueueOverflow.add(locationId);
    for (const [k, ev] of workspaceEventQueue) if (ev.locationId === locationId) workspaceEventQueue.delete(k);
  }
  scheduleWorkspaceFlush();
}

function scheduleWorkspaceFlush(delay = WORKSPACE_EVENT_FLUSH_MS) {
  if (workspaceEventTimer) return;
  workspaceEventTimer = setTimeout(() => {
    workspaceEventTimer = null;
    flushWorkspaceEvents().catch((error) => log('[workspace] 处理文件事件失败：' + error.message));
  }, delay);
  workspaceEventTimer.unref?.();
}

// 「只动了访问时间」：索引或列表缓存里记着这个文件的 mtime 与大小，现在一样 → 不算变化。都没记着就当真变了。
async function unchangedSinceKnown(locationId, rel, abs) {
  let known = workspaceIndexes.get(locationId)?.entries?.get(rel);
  if (!known) {
    const listing = workspaceCache.get(workspaceCacheKey(locationId, parentRel(rel)));
    const name = rel.slice(rel.lastIndexOf('/') + 1);
    known = listing?.items?.find((item) => item.name === name);
  }
  if (!known || known.linkType) return false;
  try {
    const st = await fsp.lstat(abs);
    return st.mtimeMs === known.mtime && st.size === known.size;
  } catch { return false; }
}

// 一批里目录太多（大面积变动）：每个目录换成离它最近的、界面列过的祖先（有人看着的那层），找不到就是位置根。
// 前端只在「事件目录 == 当前目录或其子孙」时刷新，所以并到被看过的祖先不会漏掉正在看的那一层。
function collapseWorkspaceDirs(dirs) {
  if (dirs.size <= WORKSPACE_BROADCAST_MAX) return dirs;
  const out = new Map();
  for (const ev of dirs.values()) {
    let dir = ev.dir;
    while (dir && !isWorkspaceViewed(ev.locationId, dir)) dir = parentRel(dir);
    const key = `${ev.locationId}\0${dir}`;
    if (!out.has(key)) out.set(key, { ...ev, dir, path: dir });
  }
  return out;
}

async function flushWorkspaceEvents() {
  if (workspaceEventFlushing) { scheduleWorkspaceFlush(); return; }
  workspaceEventFlushing = true;
  try {
    let batch = [...workspaceEventQueue.values()];
    workspaceEventQueue.clear();
    const overflowed = [...workspaceQueueOverflow];
    workspaceQueueOverflow.clear();
    for (const locationId of overflowed) {
      log(`[workspace] ${locationId} 文件事件积压超过 ${WORKSPACE_EVENT_QUEUE_MAX}，按整体刷新处理`);
      resyncWorkspaceLocation(locationId);
    }
    if (!batch.length) return;
    // 没有文件名的事件（rel 为空）= 系统的变更通知缓冲区溢出了（一下子变了太多），这期间具体变了什么不知道：
    // 界面正在看的目录全部作废重列、各推一条 resync。不重建整个索引——风暴里溢出会反复发生，搜索晚一点对得上无妨。
    for (const locationId of new Set(batch.filter((ev) => !ev.rel).map((ev) => ev.locationId))) {
      const at = Date.now();
      for (const key of [...workspaceViewed.keys()]) {
        if (!key.startsWith(locationId + ':')) continue;
        const dir = key.slice(locationId.length + 1);
        const wasCached = workspaceCache.delete(key);
        if (wasCached) scheduleWorkspaceRelist(locationId, dir);
        broadcast('workspace:changed', { locationId, type: 'resync', path: dir, dir, at });
      }
    }
    batch = batch.filter((ev) => ev.rel);
    if (!batch.length) return;
    const roots = new Map();
    const rootOf = (locationId) => {
      if (!roots.has(locationId)) { try { roots.set(locationId, workspaceRootFor(locationId)); } catch { roots.set(locationId, ''); } }
      return roots.get(locationId);
    };
    const sizeDeep = [];
    const sizeShallow = [];
    const kept = [];
    // 去噪：change 事件的 lstat 比对并发做（libuv 线程池），不占主线程
    await Promise.all(batch.map(async (ev) => {
      const root = rootOf(ev.locationId);
      if (!root) return;
      const abs = path.join(root, ...ev.rel.split('/').filter(Boolean));
      const dir = parentRel(ev.rel);
      if (isNoisyWorkspacePath(ev.rel)) {
        // 噪声目录里的增删 / 改名：文件夹大小作废；内容写入靠大小缓存的 TTL 兜底
        if (ev.type === 'rename') sizeDeep.push(abs);
        if (!isWorkspaceViewed(ev.locationId, dir)) {
          // 没人看着：不重列、不广播，但列表缓存照样作废（纯内存、不碰盘）——预热可能早把这个目录列进了缓存，
          // 不作废的话第一次点进去看到的是旧列表。有人看着的走下面的通用路径（作废 + 重列 + 广播）。
          workspaceCache.delete(workspaceCacheKey(ev.locationId, dir));
          workspaceCache.delete(workspaceCacheKey(ev.locationId, ev.rel));
          return;
        }
      } else if (ev.type === 'change' && !ev.own && await unchangedSinceKnown(ev.locationId, ev.rel, abs)) {
        return;
      } else if (ev.type === 'rename') sizeDeep.push(abs);
      else sizeShallow.push(abs);
      kept.push({ ...ev, dir, noisy: isNoisyWorkspacePath(ev.rel) });
    }));
    if (sizeDeep.length) dirSizer.invalidateMany(sizeDeep, { deep: true });
    if (sizeShallow.length) dirSizer.invalidateMany(sizeShallow, { deep: false });
    if (!kept.length) return;

    const now = Date.now();
    const dirs = new Map();   // `${locationId}\0${dir}` → 事件
    for (const ev of kept) {
      const key = `${ev.locationId}\0${ev.dir}`;
      const prev = dirs.get(key);
      if (!prev) dirs.set(key, { locationId: ev.locationId, type: ev.type, path: ev.rel, dir: ev.dir, at: now });
      else if (ev.type === 'rename') prev.type = 'rename';
    }
    const outgoing = collapseWorkspaceDirs(dirs);
    // 列表缓存作废 + 只重列有人看过的目录（事件触发的重列不登记监听）
    const relist = [];
    for (const ev of kept) {
      const dirKey = workspaceCacheKey(ev.locationId, ev.dir);
      if (workspaceCache.has(dirKey) && isWorkspaceViewed(ev.locationId, ev.dir)) relist.push([ev.locationId, ev.dir]);
      workspaceCache.delete(dirKey);
      workspaceCache.delete(workspaceCacheKey(ev.locationId, ev.rel));
      if (!ev.noisy) refreshWorkspaceIndexEntry(ev.locationId, ev.rel).catch(() => {});
    }
    for (const [locationId, dir] of relist) scheduleWorkspaceRelist(locationId, dir);
    for (const ev of outgoing.values()) broadcast('workspace:changed', ev);
    appendWorkspaceEventLog(kept.map((ev) => ({ locationId: ev.locationId, type: ev.type, path: ev.rel, dir: ev.dir, at: now })));
  } finally {
    workspaceEventFlushing = false;
    if (workspaceEventQueue.size || workspaceQueueOverflow.size) scheduleWorkspaceFlush();
  }
}

// 事件日志（排障用：风暴有多大、来自哪儿）：每批一次异步追加，满 5MB 轮转成 .previous。
let workspaceEventLogChain = Promise.resolve();
function appendWorkspaceEventLog(events) {
  if (!events.length) return;
  const text = events.map((ev) => JSON.stringify(ev)).join('\n') + '\n';
  // 串成一条链：上一批没写完（含轮转）下一批不插队
  workspaceEventLogChain = workspaceEventLogChain.then(async () => {
    await fsp.mkdir(path.dirname(WORKSPACE_EVENTS_PATH), { recursive: true });
    if (++workspaceEventLogChecks % 50 === 1) {
      const st = await fsp.stat(WORKSPACE_EVENTS_PATH).catch(() => null);
      if (st && st.size > WORKSPACE_EVENT_LOG_MAX) {
        await fsp.rm(WORKSPACE_EVENTS_PATH + '.previous', { force: true }).catch(() => {});
        await fsp.rename(WORKSPACE_EVENTS_PATH, WORKSPACE_EVENTS_PATH + '.previous').catch(() => {});
      }
    }
    await fsp.appendFile(WORKSPACE_EVENTS_PATH, text);
  }).catch(() => {});
}

// 父目录重列按目录合并：同一目录同时最多一次在跑、跑的期间再来的事件只记一笔补跑。
// 以前每个事件都无条件 30ms 后重列一次——录屏往库里每秒写几十帧（父目录两万多项）时，
// 加上每个目录事件都触发整库重建索引，主进程 V8 堆一路涨到 4GB 上限 OOM 闪退（2026-09-30、10-02 两次）。
const WORKSPACE_RELIST_DELAY = 150;
const WORKSPACE_RELIST_BUSY_DELAY = 1_000;   // 风暴中补跑的间隔：列表晚一秒对得上，换主进程不被重列占满
const workspaceRelists = new Map();   // cacheKey → { timer, running, dirty }
function scheduleWorkspaceRelist(locationId, dir, delay = WORKSPACE_RELIST_DELAY) {
  const key = workspaceCacheKey(locationId, dir);
  const job = workspaceRelists.get(key) || { timer: null, running: false, dirty: false };
  workspaceRelists.set(key, job);
  if (job.running) { job.dirty = true; return; }
  if (job.timer) return;
  job.timer = setTimeout(async () => {
    job.timer = null;
    job.running = true;
    try { await listWorkspace({ locationId, rel: dir }, true, { watch: false }); } catch {}
    job.running = false;
    if (job.dirty) { job.dirty = false; scheduleWorkspaceRelist(locationId, dir, WORKSPACE_RELIST_BUSY_DELAY); }
    else workspaceRelists.delete(key);
  }, delay);
  job.timer.unref?.();
}

// 新出现的目录（新建、改名过来、整棵搬进来）只补扫那一棵子树（有上限），合并成一秒一次。
// 以前是整库重建（最多 10 万项）：库一旦超过 10 万项，超出部分的目录永远不在索引里，于是那里的每个事件
// 都触发一次整库重建，风暴期间几乎一直在重建（T2）。
const WORKSPACE_SUBTREE_DELAY = 1_000;
const WORKSPACE_SUBTREE_BUDGET = 5_000;
const workspaceSubtreeJobs = new Map();   // `${locationId}\0${rel}` → timer
function scheduleWorkspaceSubtreeIndex(locationId, rel) {
  const key = `${locationId}\0${rel}`;
  if (workspaceSubtreeJobs.has(key)) return;
  // 已经排着祖先目录的补扫：它会顺带扫到这里
  for (const other of workspaceSubtreeJobs.keys()) {
    const [loc, r] = other.split('\0');
    if (loc === locationId && (r === '' || rel.startsWith(r + '/'))) return;
  }
  const timer = setTimeout(() => {
    workspaceSubtreeJobs.delete(key);
    indexWorkspaceSubtree(locationId, rel).catch(() => {});
  }, WORKSPACE_SUBTREE_DELAY);
  timer.unref?.();
  workspaceSubtreeJobs.set(key, timer);
}

// 广度优先扫一棵子树进现有索引：浅层先进，预算或索引总量到顶就停。预算用完还没扫完（整棵拷进来 / git clone
// 一个大工程）就给索引记一笔 stale：下次搜索 / 看「最近」时先用现有结果、后台整库重建补齐（ensureFreshWorkspaceIndex）。
// 索引总量到顶不记——整库重建同样到顶，记了只会每次搜索都白重建一遍。
async function indexWorkspaceSubtree(locationId, rel) {
  const state = workspaceIndexes.get(locationId);
  if (!state?.ready || state.building) return;
  const root = workspaceRootFor(locationId);
  const pending = [{ target: path.join(root, ...rel.split('/').filter(Boolean)), rel }];
  let visited = 0;
  while (pending.length && visited < WORKSPACE_SUBTREE_BUDGET && state.entries.size < WORKSPACE_INDEX_LIMIT) {
    const { target, rel: dirRel } = pending.shift();
    let children = [];
    try { children = await fsp.readdir(target, { withFileTypes: true }); } catch { continue; }
    for (const child of children) {
      const childRel = dirRel ? `${dirRel}/${child.name}` : child.name;
      if (workspaceIndexSkip.has(child.name) || isNoisyWorkspacePath(childRel)) continue;
      const childPath = path.join(target, child.name);
      try {
        const item = await workspaceItem(root, childPath, child.name);
        state.entries.set(item.rel, item);
        if (item.isDir && !item.linkType) pending.push({ target: childPath, rel: item.rel });
      } catch {}
      visited += 1;
      if (visited % 256 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
      if (visited >= WORKSPACE_SUBTREE_BUDGET) break;
    }
  }
  if (visited >= WORKSPACE_SUBTREE_BUDGET && state.entries.size < WORKSPACE_INDEX_LIMIT) {
    state.stale = true;
    log(`[workspace] ${locationId}:${rel} 新增子树超过 ${WORKSPACE_SUBTREE_BUDGET} 项，下次搜索时后台整库重建索引`);
  }
}

async function buildWorkspaceIndex(locationId = 'primary', force = false) {
  const existing = getLru(workspaceIndexes, locationId);
  if (existing?.building) return existing.building;
  if (existing?.ready && !force) return existing;
  const state = existing || { entries: new Map(), ready: false, building: null, builtAt: 0 };
  const job = (async () => {
    const root = workspaceRootFor(locationId);
    const entries = new Map();
    const pending = [{ target: root, depth: 0, rel: '' }];
    let visited = 0;
    while (pending.length && visited < WORKSPACE_INDEX_LIMIT) {
      const { target, depth, rel } = pending.pop();
      let children = [];
      try { children = await fsp.readdir(target, { withFileTypes: true }); } catch { continue; }
      for (const child of children) {
        const childRel = rel ? `${rel}/${child.name}` : child.name;
        // 只跳重目录与噪声路径（worktree、依赖…），点开头的照常入索引
        if (workspaceIndexSkip.has(child.name) || isNoisyWorkspacePath(childRel)) continue;
        const childPath = path.join(target, child.name);
        try {
          const item = await workspaceItem(root, childPath, child.name);
          entries.set(item.rel, item);
          if (item.isDir && !item.linkType && depth < 32) pending.push({ target: childPath, depth: depth + 1, rel: item.rel });
        } catch {}
        visited += 1;
        if (visited % 256 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
        if (visited >= WORKSPACE_INDEX_LIMIT) break;
      }
    }
    state.entries = entries;
    state.ready = true;
    state.stale = false;
    state.builtAt = Date.now();
    return state;
  })().finally(() => { state.building = null; });
  state.building = job;
  setLru(workspaceIndexes, locationId, state, WORKSPACE_INDEX_MAX);
  return job;
}

async function refreshWorkspaceIndexEntry(locationId, rel) {
  const state = getLru(workspaceIndexes, locationId);
  if (!state?.ready || !rel) return;
  const previous = state.entries.get(rel);
  const hit = resolveWorkspace(rel, locationId);
  let item = null;
  try { item = await workspaceItem(hit.root, hit.target); } catch {}
  if (!item) {
    // 删了 / 改名走了：目录连同整棵子树出索引（只有这时才需要扫一遍键）。
    state.entries.delete(rel);
    if (previous?.isDir) {
      for (const key of state.entries.keys()) if (key.startsWith(rel + '/')) state.entries.delete(key);
    }
    return;
  }
  state.entries.set(item.rel, item);
  // 目录里每个文件的增删都有自己的事件，目录自身的「变化」只是 mtime 动了——不必重扫。
  // 只有索引里原来没有的目录（新建、改名过来、整棵搬进来）才补扫那一棵子树，合并成一秒一次。
  if (item.isDir && !item.linkType && !previous?.isDir) scheduleWorkspaceSubtreeIndex(locationId, item.rel);
}

async function searchWorkspaceNative(payload = {}) {
  const locationId = String(payload.locationId || 'primary');
  const query = String(payload.query || '').trim().toLocaleLowerCase();
  if (!query) return { items: [], native: true, indexed: true };
  await ensureFreshWorkspaceIndex(locationId);
  const state = getLru(workspaceIndexes, locationId);
  const items = [];
  for (const item of state?.entries?.values() || []) {
    if (!item.rel.toLocaleLowerCase().includes(query)) continue;
    items.push({ ...item, parent: item.rel.includes('/') ? item.rel.slice(0, item.rel.lastIndexOf('/')) : '' });
    if (items.length >= 200) break;
  }
  items.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.rel.localeCompare(b.rel, 'zh-CN'));
  return { items, native: true, indexed: true, truncated: items.length >= 200 };
}

function resyncWorkspaceLocation(locationId) {
  const prefix = `${locationId}:`;
  const cachedDirs = new Set(['']);
  for (const key of [...workspaceCache.keys()]) {
    if (!key.startsWith(prefix)) continue;
    cachedDirs.add(key.slice(prefix.length));
    workspaceCache.delete(key);
  }
  buildWorkspaceIndex(locationId, true).catch((error) => log(`[workspace] index ${locationId} rebuild failed: ${error.message}`));
  const at = Date.now();
  for (const dir of cachedDirs) {
    broadcast('workspace:changed', { locationId, type: 'resync', path: dir, dir, at });
  }
}

function workspaceWatchFailed(locationId, watcher, error) {
  if (watcher && workspaceWatchers.get(locationId) !== watcher) return;
  try { watcher?.close(); } catch {}
  workspaceWatchers.delete(locationId);
  if (isQuitting) return;
  const failures = Number(workspaceWatchFailures.get(locationId) || 0) + 1;
  workspaceWatchFailures.set(locationId, failures);
  const delay = Math.min(30_000, 500 * (2 ** Math.min(6, failures - 1)));
  log(`[workspace] watch ${locationId} failed: ${error.message}; retry in ${delay}ms`);
  if (failures === 1) {
    try {
      if (Notification.isSupported()) {
        new Notification({
          title: t('工作空间文件监控已中断'),
          body: t('正在自动恢复，恢复完成前文件列表可能延迟刷新。'),
        }).show();
      }
    } catch {}
  }
  if (workspaceWatchRetries.has(locationId)) return;
  const timer = setTimeout(() => {
    workspaceWatchRetries.delete(locationId);
    ensureWorkspaceWatch(locationId).catch(() => {});
  }, delay);
  timer.unref?.();
  workspaceWatchRetries.set(locationId, timer);
}

// 监听策略（T3）：
//   · 默认工作区（primary，且不是整盘）—— 整棵树递归监听，索引随事件增量维护；
//   · 其余位置（侧栏添加的文件夹、C:\ D:\ 这类整盘）—— 只给「正在看的目录」挂非递归监听，最多 8 个（LRU），
//     前端离开这个位置时 workspace:release 把它们排到最先淘汰。以前整盘位置第一次列目录就对整个盘递归监听、永不注销：
//     C:\ 静止时就有 87 事件/秒（用户目录、杀软、Autodesk），单这一项吃掉约三分之一主线程。
//     这类位置的列表缓存只在目录监听活着时才算数（workspaceCacheTrusted）；搜索 / 「最近」按需扫描，
//     索引超过一分钟先用旧的、后台重建（见 ensureFreshWorkspaceIndex）。
const WORKSPACE_DIR_WATCH_MAX = 8;
const workspaceDirWatchers = new Map();   // `${locationId}\0${rel}` → FSWatcher（插入序 = LRU）

function wantsRecursiveWatch(locationId) {
  if (locationId !== 'primary') return false;
  try { return !isDriveRoot(workspaceRootFor('primary')); } catch { return false; }
}

// 监听一关，这个目录的列表缓存就再也收不到作废事件：一并删掉（listWorkspace 也只认挂着监听的缓存，见 workspaceCacheTrusted）
function closeDirWatch(key) {
  const watcher = workspaceDirWatchers.get(key);
  workspaceDirWatchers.delete(key);
  try { watcher?.close(); } catch {}
  const cut = key.indexOf('\0');
  if (cut > 0) workspaceCache.delete(workspaceCacheKey(key.slice(0, cut), key.slice(cut + 1)));
}

// 递归监听的位置还要监听本身活着（出错断开、等重试期间事件同样收不到；恢复时 resyncWorkspaceLocation 会整体作废）
function workspaceCacheTrusted(locationId, rel) {
  if (wantsRecursiveWatch(locationId)) return workspaceWatchers.has(locationId);
  return workspaceDirWatchers.has(`${locationId}\0${rel}`);
}

function ensureDirWatch(locationId, rel = '') {
  const key = `${locationId}\0${rel}`;
  const hit = workspaceDirWatchers.get(key);
  if (hit) { workspaceDirWatchers.delete(key); workspaceDirWatchers.set(key, hit); return true; }
  let target;
  try { target = resolveWorkspace(rel, locationId).target; } catch { return false; }
  let watcher;
  try {
    watcher = fs.watch(target, { recursive: false }, (eventType, filename) => {
      if (!filename) return;
      publishWorkspaceChange(locationId, eventType, rel ? `${rel}/${filename}` : String(filename));
    });
  } catch { return false; }   // 没权限 / 已消失：这个目录不实时刷新，列表照常能用
  watcher.on('error', () => { if (workspaceDirWatchers.get(key) === watcher) closeDirWatch(key); });
  workspaceDirWatchers.set(key, watcher);
  while (workspaceDirWatchers.size > WORKSPACE_DIR_WATCH_MAX) closeDirWatch(workspaceDirWatchers.keys().next().value);
  return true;
}

// 前端离开某个位置（换位置 / 关掉文件面板）：它的目录监听挪到 LRU 最前、下次超额时先被收掉，不当场关。
// 同一位置可能还有别的视图开着（文件页和侧边文件面板在同一个窗口里，按调用方分不出来），当场关会让那边
// 静静失去实时刷新；非递归监听最多 8 个，多挂一会儿的成本可以忽略。监听真被收掉时缓存随之作废（closeDirWatch）。
// close=true（移除位置）才当场全关。不带 locationId = 全部。
function releaseWorkspaceWatches(locationId = '', { close = false } = {}) {
  const id = String(locationId || '');
  const released = [...workspaceDirWatchers.keys()].filter((key) => !id || key.startsWith(id + '\0'));
  if (close) {
    for (const key of released) closeDirWatch(key);
    return { ok: true };
  }
  const rest = [...workspaceDirWatchers].filter(([key]) => !released.includes(key));
  const front = released.map((key) => [key, workspaceDirWatchers.get(key)]);
  workspaceDirWatchers.clear();
  for (const [key, watcher] of [...front, ...rest]) workspaceDirWatchers.set(key, watcher);
  return { ok: true };
}

// 索引过期了先用旧的、后台重建（stale-while-revalidate），只有从没建过时才等：
//   · 非递归监听的位置没有增量维护，超过一分钟算过期——以前是每次搜索都先 await 整盘重扫（十几秒转圈）；
//   · 新目录的子树补扫用完预算没扫完（state.stale，见 indexWorkspaceSubtree）——递归监听的位置也要补一次整库重建。
async function ensureFreshWorkspaceIndex(locationId) {
  const state = workspaceIndexes.get(locationId);
  if (!state?.ready) return buildWorkspaceIndex(locationId);
  const expired = state.stale || (!wantsRecursiveWatch(locationId) && Date.now() - Number(state.builtAt || 0) > 60_000);
  if (expired && !state.building) {
    buildWorkspaceIndex(locationId, true).catch((error) => log(`[workspace] index ${locationId} rebuild failed: ${error.message}`));
  }
  return state;
}

async function ensureWorkspaceWatch(locationId = 'primary', rel = '') {
  if (!wantsRecursiveWatch(locationId)) return ensureDirWatch(locationId, rel);
  if (workspaceWatchers.has(locationId)) return true;
  if (workspaceWatchRetries.has(locationId)) return false;
  const root = workspaceRootFor(locationId);
  try {
    const watcher = fs.watch(root, { recursive: true }, (eventType, filename) => publishWorkspaceChange(locationId, eventType, filename));
    workspaceWatchers.set(locationId, watcher);
    watcher.on('error', (error) => workspaceWatchFailed(locationId, watcher, error));
    if (workspaceWatchFailures.has(locationId)) {
      workspaceWatchFailures.delete(locationId);
      log(`[workspace] watch ${locationId} recovered`);
      resyncWorkspaceLocation(locationId);
    }
    return true;
  } catch (error) {
    workspaceWatchFailed(locationId, null, error);
    return false;
  }
}

async function warmWorkspace(locationId = 'primary') {
  await listWorkspace({ locationId, rel: '' }).catch(() => {});
  await ensureWorkspaceWatch(locationId);
  // 递归监听的位置预建索引（之后随事件增量维护）；整盘 / 侧栏位置等到真要搜索、看「最近」时再建
  if (wantsRecursiveWatch(locationId)) {
    buildWorkspaceIndex(locationId).catch((error) => log(`[workspace] index ${locationId} failed: ${error.message}`));
  }
  writeWorkspaceDescriptor();
  // 预列根下的子目录，第一次点进去不用等。只给递归监听的位置做：其余位置的子目录没挂监听，
  // 缓存收不到作废事件、listWorkspace 也不认（workspaceCacheTrusted），预列了也是白读盘。噪声目录（.git…）不预列。
  if (!wantsRecursiveWatch(locationId)) return;
  const rootList = getLru(workspaceCache, workspaceCacheKey(locationId, ''));
  const dirs = (rootList?.items || []).filter((item) => item.isDir && !item.linkType && !isNoisyWorkspacePath(item.name)).slice(0, 80);
  let index = 0;
  const step = async () => {
    const item = dirs[index++];
    if (!item) return;
    await listWorkspace({ locationId, rel: item.name }, false, { watch: false }).catch(() => {});
    setTimeout(step, 0);
  };
  setTimeout(step, 0);
}

async function chooseWorkspaceLocation(ownerWin = null) {
  const result = await dialog.showOpenDialog(ownerWin || win, {
    title: t('添加到 Bridge 的位置'),
    buttonLabel: t('添加此文件夹'),
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths[0]) return { canceled: true };
  const root = path.resolve(result.filePaths[0]);
  if (root === primaryWorkspaceRoot()) return { canceled: false, location: publicWorkspaceLocations()[0] };
  const id = locationIdForPath(root);
  const locations = storedWorkspaceLocations().filter((item) => item.id !== id);
  locations.unshift({ id, path: root, name: path.basename(root) || root, lastOpenedAt: Date.now() });
  writeWorkspaceLocations(locations.slice(0, 20));
  await warmWorkspace(id);
  return { canceled: false, location: publicWorkspaceLocations().find((item) => item.id === id) };
}

function removeWorkspaceLocation(locationId) {
  const id = String(locationId || '');
  if (!id || id === 'primary') throw new Error(t('无法移除默认工作空间'));
  const locations = storedWorkspaceLocations();
  if (!locations.some((item) => item.id === id)) return { ok: true };
  writeWorkspaceLocations(locations.filter((item) => item.id !== id));
  try { workspaceWatchers.get(id)?.close(); } catch {}
  workspaceWatchers.delete(id);
  const retry = workspaceWatchRetries.get(id);
  if (retry) clearTimeout(retry);
  workspaceWatchRetries.delete(id);
  workspaceWatchFailures.delete(id);
  releaseWorkspaceWatches(id, { close: true });
  workspaceIndexes.delete(id);
  for (const key of [...workspaceCache.keys()]) if (key.startsWith(id + ':')) workspaceCache.delete(key);
  return { ok: true };
}

function nativeWorkspacePayload(payload, { writable = false, allowRoot = true } = {}) {
  const input = payload && typeof payload === 'object' ? payload : { rel: payload };
  return resolveWorkspace(input.rel || '', String(input.locationId || 'primary'), { writable, allowRoot });
}

async function workspaceMkdir(payload = {}) {
  const parent = nativeWorkspacePayload(payload, { writable: true });
  await assertWorkspacePath(parent);
  const name = safeWorkspaceName(payload.name);
  await fsp.mkdir(path.join(parent.target, name));
  publishWorkspaceChange(parent.locationId, 'rename', parent.rel ? `${parent.rel}/${name}` : name, { own: true });
  return { ok: true, name };
}

// 新建文件（工作空间「新建 Markdown」）：flag 'wx' 只建不覆盖，同名已存在直接报错。
async function workspaceCreateFile(payload = {}) {
  const parent = nativeWorkspacePayload(payload, { writable: true });
  await assertWorkspacePath(parent);
  const name = safeWorkspaceName(payload.name);
  const content = String(payload.content ?? '');
  if (Buffer.byteLength(content, 'utf8') > 10 * 1024 * 1024) throw new Error(t('文本文件超过 10 MB'));
  try { await fsp.writeFile(path.join(parent.target, name), content, { encoding: 'utf8', flag: 'wx' }); }
  catch (error) { throw error?.code === 'EEXIST' ? new Error(t('同名文件或文件夹已存在')) : error; }
  publishWorkspaceChange(parent.locationId, 'rename', parent.rel ? `${parent.rel}/${name}` : name, { own: true });
  return { ok: true, name };
}

// 右键「压缩…」：弹 Windows 自带的「创建存档」向导（compress-wizard.cjs）。payload 同剪贴板：
// { rels, locationId }（原生位置）或 { root, rels }（云端作用域——壳与服务端同机，根就是本机路径）。
// 向导开着期间这个调用一直挂着；关掉后回 { ok, archive }（取消＝archive 空串）。
async function workspaceCompressWizard(payload = {}) {
  if (process.platform !== 'win32') return { ok: false, error: 'unsupported' };
  const targets = (await workspaceTargets(payload, 500)).filter((hit) => fs.existsSync(hit.abs));
  if (!targets.length) return { ok: false, error: t('文件不存在') };
  const result = await openCompressWizard(targets.map((hit) => hit.abs), {
    log: (text) => log(`[compress-wizard] ${text.replace(/\s+/g, ' ').slice(0, 600)}`),
  });
  if (result.ok && result.archive && !payload.root) {
    const locationId = String(payload.locationId || 'primary');
    const root = workspaceRootFor(locationId);
    if (isInside(root, result.archive)) publishWorkspaceChange(locationId, 'rename', path.relative(root, result.archive), { own: true });
  }
  return result;
}

async function workspaceRename(payload = {}) {
  const source = nativeWorkspacePayload(payload, { writable: true, allowRoot: false });
  await assertWorkspacePath(source, { allowSymlinkLeaf: true });
  const name = safeWorkspaceName(payload.name);
  const target = path.join(path.dirname(source.target), name);
  if (fs.existsSync(target)) throw new Error(t('同名文件或文件夹已存在'));
  await fsp.rename(source.target, target);
  publishWorkspaceChange(source.locationId, 'rename', source.rel, { own: true });
  publishWorkspaceChange(source.locationId, 'rename', path.relative(source.root, target), { own: true });
  return { ok: true, name };
}

async function workspaceTrash(payload = {}) {
  const hit = nativeWorkspacePayload(payload, { writable: true, allowRoot: false });
  await assertWorkspacePath(hit, { allowSymlinkLeaf: true });
  if (!fs.existsSync(hit.target)) throw new Error(t('文件不存在'));
  await shell.trashItem(hit.target);
  publishWorkspaceChange(hit.locationId, 'rename', hit.rel, { own: true });
  return { ok: true, trashed: true };
}

async function workspaceTransfer(payload = {}, mode = 'copy') {
  const source = nativeWorkspacePayload({ rel: payload.rel, locationId: payload.locationId }, { writable: true, allowRoot: false });
  const dest = nativeWorkspacePayload({ rel: payload.dest, locationId: payload.locationId }, { writable: true });
  await assertWorkspacePath(source, { allowSymlinkLeaf: true });
  await assertWorkspacePath(dest);
  const destStat = await fsp.stat(dest.target);
  if (!destStat.isDirectory()) throw new Error(t('目标不是文件夹'));
  let target = path.join(dest.target, path.basename(source.target));
  if (source.target === target) throw new Error(t('源和目标相同'));
  if (source.target !== source.root && target.startsWith(source.target + path.sep)) throw new Error(t('无法将文件夹放入其自身'));
  target = uniqueDestination(target);
  if (mode === 'move') {
    try { await fsp.rename(source.target, target); }
    catch (error) {
      if (error.code !== 'EXDEV') throw error;
      await fsp.cp(source.target, target, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
      await fsp.rm(source.target, { recursive: true, force: true });
    }
  } else {
    await fsp.cp(source.target, target, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
  }
  publishWorkspaceChange(source.locationId, 'rename', source.rel, { own: true });
  publishWorkspaceChange(source.locationId, 'rename', path.relative(source.root, target), { own: true });
  return { ok: true, name: path.basename(target) };
}

async function workspaceOpen(payload = {}, openWith = false) {
  const hit = nativeWorkspacePayload(payload);
  await assertWorkspacePath(hit);
  if (openWith) {
    const child = spawn('rundll32.exe', ['shell32.dll,OpenAs_RunDLL', hit.target], { detached: true, windowsHide: true, stdio: 'ignore' });
    child.unref();
    return { ok: true };
  }
  const error = await shell.openPath(hit.target);
  if (error) throw new Error(error);
  return { ok: true };
}

async function workspaceReveal(payload = {}) {
  const hit = nativeWorkspacePayload(payload);
  await assertWorkspacePath(hit, { allowSymlinkLeaf: true });
  shell.showItemInFolder(hit.target);
  return { ok: true };
}

function runCapture(command, args, timeoutMs = 3500) {
  return new Promise((resolve) => {
    let stdout = '', stderr = '', settled = false;
    const child = spawn(command, args, { windowsHide: true });
    const done = (result) => { if (!settled) { settled = true; resolve(result); } };
    child.stdout?.on('data', (chunk) => { if (stdout.length < 32_768) stdout += chunk; });
    child.stderr?.on('data', (chunk) => { if (stderr.length < 8_192) stderr += chunk; });
    child.on('error', (error) => done({ ok: false, error: error.message }));
    child.on('close', (code) => done({ ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim(), code }));
    setTimeout(() => { try { child.kill(); } catch {} done({ ok: false, error: 'timeout' }); }, timeoutMs).unref?.();
  });
}

async function workspaceInspect(payload = {}) {
  const hit = nativeWorkspacePayload(payload);
  await assertWorkspacePath(hit, { allowSymlinkLeaf: true });
  const item = await workspaceItem(hit.root, hit.target);
  let writable = true, readable = true, realPath = hit.target;
  try { await fsp.access(hit.target, fs.constants.R_OK); } catch { readable = false; }
  try { await fsp.access(hit.target, fs.constants.W_OK); } catch { writable = false; }
  try { realPath = await fsp.realpath(hit.target); } catch {}
  const acl = process.platform === 'win32' ? await runCapture('icacls.exe', [hit.target, '/Q']) : { ok: false };
  return {
    ...item,
    absolutePath: hit.target,
    realPath,
    readable,
    writable,
    longPath: hit.target.length >= 260,
    acl: acl.ok ? acl.stdout : '',
  };
}

async function workspaceThumbnail(payload = {}) {
  const hit = nativeWorkspacePayload(payload);
  await assertWorkspacePath(hit);
  const stat = await fsp.stat(hit.target);
  const size = Math.max(16, Math.min(256, Number(payload.size) || 64));
  const key = `${hit.target}:${stat.mtimeMs}:${stat.size}:${size}`;
  if (workspaceThumbCache.has(key)) return workspaceThumbCache.get(key);
  let image;
  try { image = await nativeImage.createThumbnailFromPath(hit.target, { width: size, height: size }); } catch {}
  if (!image || image.isEmpty()) image = await app.getFileIcon(hit.target, { size: size >= 64 ? 'large' : 'normal' });
  const result = { dataUrl: image?.isEmpty() ? '' : image.toDataURL(), width: image?.getSize().width || 0, height: image?.getSize().height || 0 };
  workspaceThumbCache.set(key, result);
  if (workspaceThumbCache.size > 500) workspaceThumbCache.delete(workspaceThumbCache.keys().next().value);
  return result;
}

async function workspaceWriteText(payload = {}) {
  const hit = nativeWorkspacePayload(payload, { writable: true, allowRoot: false });
  await assertWorkspacePath(hit);
  const content = String(payload.content ?? '');
  if (Buffer.byteLength(content, 'utf8') > 10 * 1024 * 1024) throw new Error(t('文本文件超过 10 MB'));
  const tmp = path.join(path.dirname(hit.target), `.${path.basename(hit.target)}.bridge-${process.pid}.tmp`);
  await fsp.writeFile(tmp, content, 'utf8');
  await fsp.rename(tmp, hit.target);
  publishWorkspaceChange(hit.locationId, 'change', hit.rel, { own: true });
  return { ok: true };
}

// 二进制写入（md 编辑器往侧栏位置 / 整盘里的笔记插图，M10）：{ rel, b64, locationId, overwrite }。
// rel 是目标文件的相对路径；上级文件夹不存在就建（先确认最近一层已存在的上级解析后仍在位置之内，再 mkdir，
// 防经目录联接建到外面去）。先写进本次独有的临时文件（pid + 随机串：并发写同一个 rel 不共用临时文件）；
// 要求覆盖才 rename 顶掉同名；否则 placeExclusive 原子占名，同名已在（含并发的另一次刚占下）就换成「名字 (2).png」。
// 回 { ok, rel, name }（实际落下的相对路径与文件名）。
const WORKSPACE_B64_MAX = 30 * 1024 * 1024;
async function workspaceWriteB64(payload = {}) {
  const hit = nativeWorkspacePayload(payload, { writable: true, allowRoot: false });
  const b64 = String(payload.b64 ?? '');
  if (b64.length > Math.ceil(WORKSPACE_B64_MAX / 3) * 4 + 4) throw new Error(t('文件超过 30 MB'));
  const data = Buffer.from(b64, 'base64');
  const realRoot = await fsp.realpath(hit.root).catch(() => hit.root);
  let existing = path.dirname(hit.target);
  while (!fs.existsSync(existing) && isInside(hit.root, path.dirname(existing)) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  const realExisting = await fsp.realpath(existing).catch(() => existing);
  if (!isInside(realRoot, realExisting)) throw new Error(t('链接目标位于工作空间之外'));
  const missing = path.relative(existing, path.dirname(hit.target));
  await fsp.mkdir(path.dirname(hit.target), { recursive: true });
  // 新建了上级文件夹：最上面那层也报一次，列着它上级的视图才看得到
  if (missing && fs.existsSync(existing) && isInside(hit.root, existing)) {
    publishWorkspaceChange(hit.locationId, 'rename', path.relative(hit.root, path.join(existing, missing.split(path.sep)[0])).split(path.sep).join('/'), { own: true });
  }
  const tmp = path.join(path.dirname(hit.target), `.${path.basename(hit.target)}.bridge-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  let target = hit.target;
  let replaced = false;
  try {
    await fsp.writeFile(tmp, data, { flag: 'wx' });
    if (payload.overwrite) {
      replaced = fs.existsSync(target);
      if (replaced) await assertWorkspacePath(hit);   // 覆盖已有文件：它本身是链接时目标也得在位置之内
      await renameReplacing(tmp, target);
    } else {
      target = await placeExclusive(tmp, hit.target);
    }
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});   // 成功时它已经不在了；中途失败别留 .tmp 在用户目录里
  }
  const rel = path.relative(hit.root, target).split(path.sep).join('/');
  publishWorkspaceChange(hit.locationId, replaced ? 'change' : 'rename', rel, { own: true });
  return { ok: true, rel, name: path.basename(target) };
}

async function importWorkspaceSelection(payload = {}, directory = false, ownerWin = null) {
  const dest = nativeWorkspacePayload(payload, { writable: true });
  await assertWorkspacePath(dest);
  const result = await dialog.showOpenDialog(ownerWin || win, {
    title: directory ? t('选择要导入的文件夹') : t('选择要导入的文件'),
    buttonLabel: t('导入'),
    properties: directory ? ['openDirectory'] : ['openFile', 'multiSelections'],
  });
  if (result.canceled) return { canceled: true, items: [] };
  const imported = [];
  for (const source of result.filePaths) {
    const target = uniqueDestination(path.join(dest.target, path.basename(source)));
    await fsp.cp(source, target, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
    imported.push(path.basename(target));
    publishWorkspaceChange(dest.locationId, 'rename', path.relative(dest.root, target), { own: true });
  }
  return { canceled: false, items: imported };
}

// 桌面拖拽导入：renderer 经 webUtils 拿到 OS 拖入文件的绝对路径后交主进程原生复制。
// 与 importWorkspaceSelection 同一套落点守卫；防把文件夹拖进它自己的子孙（无限递归复制）。
// move 只给主进程内部用（系统剪贴板里的「剪切」）：IPC 的 workspace:import-paths 恒为复制，
// renderer 不能借它删掉任意绝对路径上的源文件。
async function importWorkspacePaths(payload = {}, { move = false } = {}) {
  const dest = nativeWorkspacePayload({ rel: payload.rel, locationId: payload.locationId }, { writable: true });
  await assertWorkspacePath(dest);
  const list = (Array.isArray(payload.paths) ? payload.paths : [])
    .map((item) => String(item || '')).filter((item) => path.isAbsolute(item)).slice(0, 500);
  const imported = [];
  const errors = [];
  for (const source of list) {
    try {
      const src = path.resolve(source);
      const stat = await fsp.stat(src);
      if (move && path.dirname(src).toLowerCase() === dest.target.toLowerCase()) { imported.push(path.basename(src)); continue; }   // 原地剪切=无操作
      const target = uniqueDestination(path.join(dest.target, path.basename(src)));
      if (stat.isDirectory() && isInside(src, target)) throw new Error(t('无法将文件夹放入其自身'));
      if (move) {
        try { await fsp.rename(src, target); }
        catch (error) {
          if (error.code !== 'EXDEV') throw error;
          await fsp.cp(src, target, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
          await fsp.rm(src, { recursive: true, force: true });
        }
      } else {
        await fsp.cp(src, target, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
      }
      imported.push(path.basename(target));
      publishWorkspaceChange(dest.locationId, 'rename', path.relative(dest.root, target), { own: true });
    } catch (error) { errors.push(t('{name}：{error}', { name: path.basename(source), error: String(error.message) })); }
  }
  return { ok: !errors.length, items: imported, errors };
}

// 工作空间行 → 本机绝对路径。两种来源与拖出（drag:workspace / drag:start）同口径：
//   { rels, locationId }  授权位置（主进程解析 + 链接越界校验）
//   { root, rels }        云端作用域：bridge 服务端的工作空间绝对路径（壳与服务端恒在同一台机器）
async function workspaceTargets(payload = {}, limit = 1000) {
  const rels = Array.isArray(payload.rels) ? payload.rels.slice(0, limit).map((rel) => String(rel)) : [];
  const out = [];
  if (payload.root) {
    const root = String(payload.root);
    if (!path.isAbsolute(root)) return out;
    for (const rel of rels) {
      try { out.push({ key: rel, abs: resolveUnderRoot(root, rel).target }); } catch {}
    }
    return out;
  }
  const locationId = String(payload.locationId || 'primary');
  for (const rel of rels) {
    try {
      const hit = resolveWorkspace(rel, locationId);
      await assertWorkspacePath(hit, { allowSymlinkLeaf: true });
      out.push({ key: rel, abs: hit.target });
    } catch {}
  }
  return out;
}

// 列表「大小」列的文件夹递归大小（dir-size.cjs）：同一请求方（窗口 + 面板实例 client）只保留
// 最新一个作业；缓存命中的当场返回，其余算完一个推一个（大目录途中还会推进度）。
// scope 原样回传，renderer 据此把结果记到正确的位置下（切位置时旧作业的尾包不会串台）。
async function workspaceDirSizes(sender, payload = {}) {
  const tag = String(payload.client || '');
  const client = `${sender.id}:${tag}`;
  const scope = String(payload.scope || '');
  const targets = await workspaceTargets(payload, 2000);
  // fresh＝F5 全部重算。staleItems / staleDirs：云端作用域不在 watcher 覆盖内，面板自己动过什么自己报——
  // items＝被移走/删掉的项本身（连子树带上级作废），dirs＝收进东西的目标文件夹（只作废它和上级）。
  for (const [rels, deep] of [[payload.staleItems, true], [payload.staleDirs, false]]) {
    if (!Array.isArray(rels) || !rels.length) continue;
    for (const hit of await workspaceTargets({ ...payload, rels }, 500)) dirSizer.invalidate(hit.abs, { deep });
  }
  if (!targets.length) { dirSizer.cancel(client); return { results: {} }; }
  if (payload.fresh) for (const hit of targets) dirSizer.invalidate(hit.abs);
  const { results } = dirSizer.start(client, targets, (evt) => {
    if (sender.isDestroyed()) { dirSizer.cancel(client); return; }
    sender.send('workspace:dir-size', { ...evt, client: tag, scope });
  });
  return { results };
}

// Ctrl+C / Ctrl+X：把选中项作为真正的文件（CF_HDROP）写进 Windows 剪贴板，Explorer/微信/Word 都能粘。
async function writeWorkspaceClipboard(payload = {}) {
  const targets = await workspaceTargets(payload, 1000);
  const paths = targets.map((hit) => hit.abs).filter((p) => fs.existsSync(p));
  if (!paths.length) return { ok: false, error: t('没有可复制的文件') };
  try { return await fileClipboard.write(paths, { cut: Boolean(payload.cut) }); }
  catch (error) {
    log('[clipboard] write files failed: ' + error.message);
    return { ok: false, error: error.message };
  }
}

// Ctrl+V：读系统剪贴板里的文件粘进授权位置。skipOurs＝剪贴板仍是本 app 刚写的那份、且调用方
// 自己能走内部复制/移动（同位置 rel 直操作，更快也保留剪切语义）时，只回报不动手。
// 剪切（资源管理器 Ctrl+X 或本 app 的剪切）粘完照 Explorer 的规矩清空剪贴板。
async function pasteWorkspaceClipboard(payload = {}) {
  let clip;
  try { clip = await fileClipboard.read(); }
  catch (error) { return { handled: false, reason: 'error', error: error.message }; }
  if (!clip.paths.length) return { handled: false, reason: 'empty' };
  if (clip.ours && payload.skipOurs) return { handled: false, reason: 'ours', cut: clip.cut };
  const result = await importWorkspacePaths({ rel: payload.rel, locationId: payload.locationId, paths: clip.paths }, { move: clip.cut });
  if (clip.cut && result.items.length) { try { clipboard.clear(); } catch {} }
  return { handled: true, cut: clip.cut, ours: clip.ours, ...result };
}

// 本 app 内部完成了一次剪切粘贴后调用：剪贴板若仍是那份剪切清单就清掉（源文件已经搬走了）。
async function clearOwnClipboard() {
  if (!fileClipboard.lastWritten) return { ok: true, cleared: false };
  try {
    const clip = await fileClipboard.read();
    if (clip.ours) { clipboard.clear(); return { ok: true, cleared: true }; }
  } catch {}
  return { ok: true, cleared: false };
}

// 「最近」视图：直接吃搜索索引（已按 watch 增量维护），文件按 mtime 倒序取前 N。
async function workspaceRecent(payload = {}) {
  const locationId = String(payload.locationId || 'primary');
  const limit = Math.max(1, Math.min(200, Number(payload.limit) || 50));
  await ensureFreshWorkspaceIndex(locationId);
  const state = getLru(workspaceIndexes, locationId);
  const items = [...(state?.entries?.values() || [])]
    .filter((item) => !item.isDir)
    .sort((a, b) => (b.mtime || 0) - (a.mtime || 0))
    .slice(0, limit)
    .map((item) => ({ ...item, parent: item.rel.includes('/') ? item.rel.slice(0, item.rel.lastIndexOf('/')) : '' }));
  return { items, native: true };
}

async function exportWorkspaceFile(payload = {}, ownerWin = null) {
  const hit = nativeWorkspacePayload(payload, { allowRoot: false });
  await assertWorkspacePath(hit);
  const stat = await fsp.stat(hit.target);
  if (!stat.isFile()) throw new Error(t('仅支持另存文件'));
  const result = await dialog.showSaveDialog(ownerWin || win, {
    title: t('另存到电脑'),
    defaultPath: path.basename(hit.target),
    buttonLabel: t('保存'),
  });
  if (result.canceled || !result.filePath) return { canceled: true };
  await fsp.copyFile(hit.target, result.filePath);
  return { canceled: false, path: result.filePath };
}

// 主窗口加载的地址：服务端的 origin（本机服务端是 127.0.0.1:<端口>，远端是配置的地址）。
function bridgeUrl() {
  const origin = serverOrigin();
  return origin ? origin + '/' : '';
}

// 远端服务端走 Chromium 的网络栈（net.fetch：系统代理、证书库与浏览器一致）；本机回环用 Node 的 fetch 就够。
function probeFetch(url, init) {
  const { net } = require('electron');
  return serverSpec().local ? fetch(url, init) : net.fetch(url, init);
}

// alive：可选的「等的那个进程还活着吗」——它退了就不再等（最后再探一次，万一端口上本来就有别的实例在应答）。
// verify：可选的「应答的是不是我等的那个」（本机服务端：带本配置令牌认得出 self），不是就接着等。
async function waitForBridge(timeoutMs = 45000, { alive = null, verify = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  const origin = serverOrigin();
  if (!origin) return false;
  const remote = !serverSpec().local;
  while (Date.now() < deadline) {
    const stillAlive = !alive || alive();
    try {
      const response = await probeFetch(origin + '/healthz', { cache: 'no-store', signal: AbortSignal.timeout(remote ? 6000 : 900) });
      if ((response.ok || response.status === 401) && (!verify || await verify())) return true;
    } catch { /* starting / 网络不通 */ }
    if (!stillAlive) return false;
    await new Promise((resolve) => setTimeout(resolve, remote ? 1500 : 160));
  }
  return false;
}

// 远端服务端：壳只连接，不管它的生死。连不上就停在启动页报错（可重试 / 改地址）。
// 原地址连不上时先试这台服务器记下的候选地址（S1-1，见下面「地址自愈」），验明正身就换过去再连。
async function connectRemoteBridge() {
  setRuntime('starting', t('正在连接 {origin}…', { origin: serverOrigin() }));
  let ok = await waitForBridge(20000);
  if (!ok && await recoverRemoteOrigin().catch(() => false)) {
    setRuntime('starting', t('正在连接 {origin}…', { origin: serverOrigin() }));
    ok = await waitForBridge(20000);
  }
  if (!ok) setRuntime('error', t('无法连接 {origin}，请检查网络与服务器地址后重试', { origin: serverOrigin() }));
  return ok;
}

// ── 地址自愈（开源路线 S1-1）：连远端服务器（瘦客户端）时，服务器换了地址（快速隧道重启）也能自己找回来 ──
// 服务器发的网页收到新地址 / 读到候选地址后（web/src/lib/serverAddress.js），经 BridgeDesktop.connection 交给壳：
//   remember：记下这台服务器的 id、公钥、候选地址（client.json 的 server.address）——只认当前所连服务器的页面发来的；
//             公钥不信页面：第一次记（或服务器换了身份、id 变了）时，壳自己对当前所连的地址做一次 hello 验签，
//             当前服务器确实握着这把私钥才记；同一个 id 记下后公钥就钉死（TOFU），页面再交别的公钥一律不认。
//             这样即使服务器页面里跑了恶意脚本，也没法塞一把自己的公钥、再让壳把登录态搬到它的地址去。
//   follow：  要换到的地址先 GET /api/app/hello?n=<随机数> 用记下的公钥验签（服务端 src/runtime/server-address.mjs；
//             签名绑着服务端看到的 Host，经别的地址转发过来的验不过），确是同一台才换；
//             设备凭据与网页登录 cookie 一并搬到新地址，不用重新登录、不用重新登记设备。
//   启动时原地址连不上：按记下的候选挨个验签，通了就换过去（在家走局域网，或服务器已经换到的新公网地址）。
const HELLO_PREFIX = 'bridge-hello:v2:';
// Host 的规范写法，与服务端 normalizeHelloHost 同一口径：小写、去末尾的点和默认端口
function helloHost(origin) {
  try { return new URL(origin).host.toLowerCase().replace(/\.(?=:\d+$|$)/, '').replace(/:(80|443)$/, ''); } catch { return ''; }
}
function addressMemo() {
  const s = clientConfig().server;
  return s && s.kind === 'remote' && s.address && typeof s.address === 'object' ? s.address : null;
}
// 候选地址：局域网 / 本机走 Node fetch，公网走 Electron net（跟系统代理）——与 probeServerOrigin 同一口径
function originFetch(origin, url, init) {
  let local = false;
  try { local = serverLink.isPrivateHost(new URL(origin).hostname); } catch {}
  if (local) return fetch(url, init);
  const { net } = require('electron');
  return net.fetch(url, init);
}
async function helloMatches(origin, address, timeoutMs = 6000) {
  if (!address || !address.id || !address.pub || !address.pub.x) return false;
  const crypto = require('node:crypto');
  const n = crypto.randomBytes(18).toString('base64url');
  try {
    const r = await originFetch(origin, origin + '/api/app/hello?n=' + n, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return false;
    const j = await r.json();
    if (!j || j.id !== address.id || !j.sig) return false;
    const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: address.pub.x, y: address.pub.y }, format: 'jwk' });
    return crypto.verify('sha256', Buffer.from(HELLO_PREFIX + n + ':' + address.id + ':' + helloHost(origin)), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(String(j.sig), 'base64url'));
  } catch { return false; }
}
// 设备凭据（按 origin 存，server-link.cjs）与网页登录 cookie（bridge_auth / bridge_user，按 origin 存）搬到新地址
async function migrateOriginState(from, to) {
  try {
    const rec = serverLink.readDevice(CLIENT_HOME, from, deviceDecrypt);
    if (rec && !serverLink.readDevice(CLIENT_HOME, to, deviceDecrypt)) serverLink.writeDevice(CLIENT_HOME, to, rec, deviceEncrypt);
  } catch (error) { log('[address] 搬设备凭据失败：' + error.message); }
  try {
    const { session } = require('electron');
    const ses = (win && !win.isDestroyed()) ? win.webContents.session : session.defaultSession;
    const secure = new URL(to).protocol === 'https:';
    for (const c of await ses.cookies.get({ url: from })) {
      if (!/^bridge_/.test(c.name)) continue;
      const sameSite = c.sameSite === 'no_restriction' && !secure ? 'lax' : c.sameSite;
      await ses.cookies.set({
        url: to, name: c.name, value: c.value, path: c.path || '/', httpOnly: c.httpOnly, secure: secure && c.secure, sameSite,
        ...(c.expirationDate ? { expirationDate: c.expirationDate } : {}),
      });
    }
  } catch (error) { log('[address] 搬登录 cookie 失败：' + error.message); }
}
// 把远端服务器地址换成 to（调用方已验过签）：搬状态、写 client.json（地址簿跟着走，旧地址进候选）
async function switchRemoteOrigin(to, why) {
  const spec = serverSpec();
  const from = spec.origin;
  if (spec.kind !== 'remote' || !to || to === from) return false;
  const memo = addressMemo() || {};
  await migrateOriginState(from, to);
  const candidates = [from, ...(Array.isArray(memo.candidates) ? memo.candidates : [])]
    .filter((x, i, a) => x && x !== to && a.indexOf(x) === i).slice(0, 8);
  if (!saveServerChoice({ kind: 'remote', origin: to, address: { ...memo, candidates, switchedAt: new Date().toISOString() } })) return false;
  log(`[address] 服务器地址 ${from} → ${to}（${why}）`);
  return true;
}
// 启动时原地址连不上：挨个试记下的候选（最多 6 个，每个 6 秒）
async function recoverRemoteOrigin() {
  const spec = serverSpec();
  const memo = addressMemo();
  if (spec.kind !== 'remote' || !memo) return false;
  const list = (Array.isArray(memo.candidates) ? memo.candidates : []).map((o) => serverLink.normalizeOrigin(o)).filter((o) => o && o !== spec.origin).slice(0, 6);
  for (const o of list) {
    if (await helloMatches(o, memo)) return switchRemoteOrigin(o, '原地址连不上，换到候选地址');
  }
  return false;
}
// 当前所连服务器的页面（不是本地页、不是别的站）发来的才认
function fromServerPage(e) {
  let url = '';
  try { url = e.senderFrame?.url || e.sender?.getURL?.() || ''; } catch {}
  return /^https?:/i.test(url) && sameServerOrigin(url);
}
async function rememberServerAddress(e, payload = {}) {
  if (serverSpec().kind !== 'remote' || !fromServerPage(e)) return { ok: false };
  const id = String(payload.id || '');
  const pub = payload.pub && typeof payload.pub === 'object' ? { x: String(payload.pub.x || ''), y: String(payload.pub.y || '') } : null;
  if (!/^srv_[0-9a-f]{20}$/.test(id) || !pub || !pub.x || !pub.y) return { ok: false };
  const cur = serverOrigin();
  let memo = addressMemo() || {};
  const pinned = memo.id === id && memo.pub && memo.pub.x && memo.pub.y;
  // 同一个 id 的公钥记下后就钉死：页面再交一把不一样的，一律不认（见上面「地址自愈」说明）
  if (pinned && (memo.pub.x !== pub.x || memo.pub.y !== pub.y)) {
    log('[address] 页面交来的公钥和这台服务器记下的不一样，不认');
    return { ok: false, error: 'pinned' };
  }
  if (!pinned) {
    // 第一次记 / 服务器换了身份（id 变了）：当前所连的地址得真握着这把私钥，才记
    if (!(await helloMatches(cur, { id, pub }))) { log('[address] 当前服务器对这把公钥验签没过，不记'); return { ok: false, error: 'unverified' }; }
    if (serverOrigin() !== cur) return { ok: false };   // 验签这几秒里地址被换了
    memo = addressMemo() || {};
  }
  // 换了一台服务器（id 变了）：旧候选作废
  const base = memo.id && memo.id !== id ? [] : (Array.isArray(memo.candidates) ? memo.candidates : []);
  const candidates = [...(Array.isArray(payload.candidates) ? payload.candidates : []), ...base]
    .map((o) => serverLink.normalizeOrigin(o)).filter((o, i, a) => o && o !== cur && a.indexOf(o) === i).slice(0, 8);
  const next = { id, pub, candidates, updatedAt: new Date().toISOString() };
  if (JSON.stringify({ ...memo, updatedAt: '' }) === JSON.stringify({ ...next, updatedAt: '' })) return { ok: true };
  const ok = updateConfigFile(CONFIG_PATH, {}, (cfg) => (cfg.server && cfg.server.kind === 'remote' && cfg.server.origin === cur
    ? { ...cfg, server: { ...cfg.server, address: next } } : cfg), '[address] 写候选地址失败');
  forgetServerSpec();
  return { ok: Boolean(ok) };
}
let following = false;
async function followServerOrigin(e, payload = {}) {
  if (serverSpec().kind !== 'remote' || !fromServerPage(e) || following) return { ok: false };
  const to = serverLink.normalizeOrigin(payload.origin);
  const memo = addressMemo();
  if (!to || to === serverOrigin() || !memo || (payload.id && payload.id !== memo.id)) return { ok: false };
  following = true;
  try {
    // 新的临时域名可能要一会儿才解析得到：最多等 2 分钟，每 5 秒验一次
    const deadline = Date.now() + 120_000;
    while (!(await helloMatches(to, memo))) {
      if (Date.now() > deadline || serverOrigin() === to) return { ok: false };
      await new Promise((r) => setTimeout(r, 5000));
    }
    if (!(await switchRemoteOrigin(to, '服务器推来了新地址'))) return { ok: false };
    deviceAgent?.stop('服务器换了地址');
    refreshTray();
    runtimeBooted = false;
    bootRuntime().catch((error) => setRuntime('error', error.message, { error: error.stack }));
    return { ok: true, origin: to };
  } finally { following = false; }
}

// 本机服务端（managed / attach）的公网地址：托盘「访问信息」上常显，换了发系统通知（地址是临时地址时最常见）
// 这几句文案中英两份写在一起（i18n-en.cjs 字典是共用文件，这条线不动它；集成时可以挪进字典改回 t()）
let publicAddr = { origin: '', kind: '', at: 0 };   // 托盘上显示的（此刻读到的，可能是空）
let publicAddrTimer = null;
// 判断「变了没」的基准：上一次读到的【非空】地址，存在 client.json 的 publicAddr.last——
// 壳重启、装更新、电脑重启后第一次读到的地址和它不同也要通知（这正是临时地址最常见的换法）。
const lastPublicOrigin = () => { const v = clientConfig().publicAddr; return v && typeof v.last === 'string' ? v.last : ''; };
async function pollPublicAddress() {
  if (!isServerRole()) return;
  const info = await bridgeGet('/api/app/server-info', 4000);
  if (!info) return;
  const origin = String(info.publicOrigin || '');
  const kind = String(info.address?.kind || '');
  const shown = publicAddr.origin;
  publicAddr = { origin, kind, at: Date.now() };
  if (origin !== shown) refreshTray();
  // 空 = 暂时不知道（服务端刚起、新隧道还没拿到地址，或公网访问关了）：只刷新托盘，不动比较基准
  if (!origin) return;
  const prev = lastPublicOrigin();
  if (origin === prev) return;
  updateConfigFile(CONFIG_PATH, {}, (cfg) => ({ ...cfg, publicAddr: { last: origin, kind, at: new Date().toISOString() } }), '[address] 记公网地址失败');
  if (!prev || !Notification.isSupported()) return;   // 头一回知道地址：没有「变了」可说
  log(`[address] 公网地址 ${prev} → ${origin}`);
  try {
    const n = new Notification({
      title: t('公网地址已变更'),
      body: t('新地址：{url}。已连接过的手机 App 将自动切换；网页访问与已分享的链接需改用新地址。', { url: origin.replace(/^https?:\/\//, '') }),
    });
    n.on('click', () => { if (serverSpec().kind === 'managed' && isServerInitialized()) openServerSetup('access'); });
    n.show();
  } catch (error) { log('[address] 通知失败：' + error.message); }
}
function startPublicAddressWatch() {
  if (publicAddrTimer) return;
  publicAddrTimer = setInterval(() => { pollPublicAddress().catch(() => {}); }, 60_000);
  publicAddrTimer.unref?.();
  setTimeout(() => { pollPublicAddress().catch(() => {}); }, 8000).unref?.();
}

// 等旧 bridge 端口彻底不响应（= 进程真的死了）。stopBridge 的 taskkill 是异步的，
// 立刻拉新实例会撞上没死透的旧实例。连不上即返回 true；超时返回 false（调用方放行，别卡死重启）。
// port：旧实例所在的端口（重新配置可能刚换了端口，bridgeUrl() 已经是新端口了）；不给就按当前地址。
async function waitForBridgeGone(timeoutMs = 8000, port = 0) {
  const url = port ? `http://127.0.0.1:${port}/healthz` : bridgeUrl();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(700) });
      await new Promise((resolve) => setTimeout(resolve, 150));   // 还能连上 = 没死透，再等
    } catch (error) {
      // 超时 = 连上了却没应答（卡住的旧实例，端口还在它手里）：接着等；连不上（拒绝连接）才是真退出了
      if (error?.name !== 'TimeoutError') return true;
    }
  }
  return false;
}

function closeBridgeWatchdog(pid, disarm = false) {
  const record = bridgeWatchdogs.get(pid);
  if (!record || record.closing) return;
  record.closing = true;
  try {
    if (disarm) record.guard.stdin?.write('disarm\n');
    record.guard.stdin?.end();
  } catch {}
}

// 归档模式（resources/app.asar）下，交给外部子进程执行的脚本取 app.asar.unpacked 里的真实磁盘路径
function unpackedDesktopPath(rel) {
  const p = path.join(__dirname, rel);
  const unpacked = p.replace(/([\\/])app\.asar(?=[\\/]|$)/i, '$1app.asar.unpacked');
  return unpacked !== p && fs.existsSync(unpacked) ? unpacked : p;
}

// 本机服务端与看门狗使用的 Node 运行时：优先用随包 runtime\node.exe（保证子进程 process.execPath 是纯粹的 node.exe），
// 缺席时自动回落壳自身的可执行文件 + ELECTRON_RUN_AS_NODE=1。
function resolveNodeRuntime() {
  const bundled = path.join(INSTALL_ROOT, 'runtime', 'node.exe');
  if (fs.existsSync(bundled)) return { command: bundled, extraEnv: {} };
  return { command: process.execPath, extraEnv: { ELECTRON_RUN_AS_NODE: '1' } };
}

function armBridgeWatchdog(nodeSpec, pid, attempt = 0) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const spec = typeof nodeSpec === 'string' ? { command: nodeSpec, extraEnv: {} } : nodeSpec;
  const helper = unpackedDesktopPath('process-tree-watchdog.cjs');
  const guard = spawn(spec.command, [helper, String(pid)], {
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    ...(Object.keys(spec.extraEnv || {}).length ? { env: { ...process.env, ...spec.extraEnv } } : {}),
  });
  const record = { guard, closing: false };
  bridgeWatchdogs.set(pid, record);
  guard.unref();
  guard.stdin?.unref?.();
  let settled = false;
  const settle = (error, code) => {
    if (settled) return;
    settled = true;
    if (bridgeWatchdogs.get(pid) === record) bridgeWatchdogs.delete(pid);
    if (record.closing || isQuitting || bridgeProc?.pid !== pid) return;
    if (error || code !== 0) {
      log(`[runtime] bridge watchdog unavailable${error ? `: ${error.message}` : ` (exit ${code})`}`);
      if (attempt < 2) {
        const retry = setTimeout(() => armBridgeWatchdog(spec, pid, attempt + 1), 250 * (attempt + 1));
        retry.unref?.();
      }
    }
  };
  guard.once('error', (error) => settle(error));
  guard.once('exit', (code) => settle(null, code));
}

function stopBridge() {
  // 显式停（用户在控制台按停止、换服务器、退出、装更新）：排着的自动重启一并取消
  cancelManagedRestart();
  scheduleKeepOnline('停止服务端');   // 控制台「停止」不走 setRuntime：服务端停着就别再拦睡眠
  if (!bridgeProc) return;
  const proc = bridgeProc;
  const pid = proc.pid;
  bridgeProc = null;
  closeBridgeWatchdog(pid);
  // Windows 上 child.kill() 是 TerminateProcess——被杀进程的 SIGTERM handler 不会跑，
  // 它 spawn 的孙进程（真正的 bridge node、dimensio 等扩展起的子进程）会变孤儿继续占着
  // 端口和 runtime\node.exe，升级安装时表现为 DeleteFile code 5 拒绝访问。
  // 必须 taskkill /T 杀整棵树。
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.once('error', () => { try { proc.kill(); } catch {} });
    } catch {
      try { proc.kill(); } catch {}
    }
  } else {
    try { proc.kill('SIGTERM'); } catch {}
  }
}

function killOwnedBridgeTreesSync(reason = 'process-exit') {
  for (const pid of [...ownedBridgePids]) {
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 5000,
        });
      } else {
        process.kill(pid, 'SIGTERM');
      }
    } catch {}
    ownedBridgePids.delete(pid);
  }
  bridgeProc = null;
  if (reason !== 'process-exit') log(`[runtime] fatal cleanup: ${reason}`);
}

// 附着形态：生产 bridge 常驻在附着工程里（计划任务/task-server.vbs 托管），壳只连接
// 不接管——绝不 kill 旧进程、退出也不带走服务。连不上时才代为拉起一次 task-server.vbs。
async function attachHostBridge() {
  setRuntime('starting', t('正在连接本机 Bridge 服务…'));
  if (!serverConfig().token) {
    setRuntime('error', t('无法读取 {path}，请检查所附着 Bridge 工程的配置', { path: serverConfigPath() }));
    return false;
  }
  await warmWorkspace().catch((error) => log('[workspace] warm failed: ' + error.message));
  let ok = await waitForBridge(2500);
  if (!ok) {
    const vbs = path.join(attachRoot(), 'task-server.vbs');
    if (fs.existsSync(vbs)) {
      setRuntime('starting', t('Bridge 服务未运行，正在启动…'));
      try { spawn('wscript.exe', [vbs], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); }
      catch (error) { log('[attach] 拉起 task-server.vbs 失败：' + error.message); }
      ok = await waitForBridge(45000);
    }
  }
  if (!ok) setRuntime('error', t('无法连接本机 Bridge 服务（{url}），请确认服务正在运行后重试', { url: bridgeUrl() }));
  return ok;
}

// S5：端口上是不是已经有别人的服务（这台电脑上的另一套 bridge、别的程序、系统保留端口）。是就回一句人话，否则 ''。
// 以前 server-run 见到端口上有 bridge 应答就当成「自己已在运行」，壳再拿本机服务端的令牌去种 cookie，只换来别人的登录页。
// 壳只在回环上试绑（probePort 头注释：0.0.0.0 会让防火墙给壳弹警报）；只绑了某个网卡地址的程序由 server-run 兜（退出码 3）。
const managedPort = () => Number(process.env.BRIDGE_SERVER_PORT || serverConfig().port || 8787);
async function probeManagedPort(port, timeoutMs = 1500, token = String(serverConfig().token || '')) {
  const { probePort } = await loadServerSetupModule();
  return probePort({ port, token, host: '127.0.0.1', timeoutMs });
}
async function managedPortClash() {
  try {
    const port = managedPort();
    const r = await probeManagedPort(port);
    if (r.status === 'bridge') return t('端口 {port} 已被此电脑上的另一个 Bridge 服务端占用。请在系统托盘的「本机服务端 › 重新配置…」中更换端口。', { port });
    if (r.status === 'other') {
      return r.detail === 'EACCES'
        ? t('端口 {port} 已被系统保留，无法使用。请在系统托盘的「本机服务端 › 重新配置…」中更换端口。', { port })
        : t('端口 {port} 已被其他程序占用。请在系统托盘的「本机服务端 › 重新配置…」中更换端口。', { port });
    }
  } catch (error) { log('[runtime] 端口检查失败（照常启动）：' + error.message); }
  return '';
}

// 本壳管着的本机服务端实例在哪个端口上（launchOwnRuntime 拉起时记下）；adoptedRuntime = 那个实例是沿用来的——
// 上一个壳留下、server-run 判 self 后以 0 退出（superviseManagedExit），bridgeProc 管不到它。
let ownRuntimePort = 0;
let adoptedRuntime = false;

// 端口上正在监听的进程：优先走 win32-native.node 的 GetExtendedTcpTable（微秒级、零子进程）；
// 原生件缺席或受限时回落 netstat（按外部地址 *:0 认监听行，不随系统语言变化）。
function listeningPids(port) {
  if (process.platform === 'win32') {
    try {
      const native = loadWin32Native();
      const raw = native?.getListeningPids?.(port);
      if (Array.isArray(raw)) {
        return Promise.resolve(raw.filter((pid) => Number(pid) > 4 && Number(pid) !== process.pid));
      }
    } catch {}
  }
  return new Promise((resolve) => {
    let out = '';
    try {
      const ns = spawn('netstat', ['-ano', '-p', 'TCP'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      ns.stdout.on('data', (chunk) => { out += chunk.toString('latin1'); });
      ns.once('error', () => resolve([]));
      ns.once('exit', () => {
        const pids = new Set();
        for (const line of out.split(/\r?\n/)) {
          const m = /^\s*TCP\s+\S*:(\d+)\s+(?:0\.0\.0\.0|\[::\]):0\s+\S+\s+(\d+)\s*$/i.exec(line);
          if (m && Number(m[1]) === port && Number(m[2]) > 4 && Number(m[2]) !== process.pid) pids.add(Number(m[2]));
        }
        resolve([...pids]);
      });
    } catch { resolve([]); }
  });
}

// 停掉沿用来的那个实例：先确认端口上真是这份配置起的 bridge（带本配置令牌问 /api/auth 回 admin），别按端口误杀别人的进程；
// 再杀监听进程的整棵树（它的 server-run 父进程随之退出）。回 true = 确实动手了。
async function killAdoptedRuntime(port, token) {
  try {
    if ((await probeManagedPort(port, 1500, token || String(serverConfig().token || ''))).status !== 'self') return false;
  } catch { return false; }
  const pids = process.platform === 'win32' ? await listeningPids(port) : [];
  for (const pid of pids) {
    log(`[runtime] 停掉沿用来的本机服务端实例（端口 ${port}，PID ${pid}）`);
    try { spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 }); } catch {}
  }
  return pids.length > 0;
}

// 停掉本壳管着的本机服务端（重启 / 重新配置 / 控制台「停止」/ 改连远端）：自己 spawn 的杀进程树；沿用来的按端口找进程杀。
// 回旧实例所在的端口（没有可停的回 0），调用方拿它等端口释放。token：认 self 用的令牌（改连远端时调用方先记下的）。
async function stopOwnRuntime({ token = '' } = {}) {
  const port = ownRuntimePort;
  const spawned = Boolean(bridgeProc);
  stopBridge();   // 没有 bridgeProc 时也要调：排着的自动重启一并取消
  if (spawned) { adoptedRuntime = false; return port; }
  if (!adoptedRuntime || !port) return 0;
  adoptedRuntime = false;
  return (await killAdoptedRuntime(port, token)) ? port : 0;
}

async function launchOwnRuntime() {
  // 先停本壳在跑的那个实例，等它所在的端口（重新配置可能刚换了端口）彻底不应答。taskkill 是异步的：若旧实例还活着，
  // 新 server-run.mjs 会误判「已在运行」而不重起服务，改了的配置就没吃进新进程；换了端口时两套实例还会共用同一个数据根。
  const prevPort = await stopOwnRuntime();
  if (prevPort && !(await waitForBridgeGone(8000, prevPort))) {
    setRuntime('error', t('本机服务端的旧实例（端口 {port}）未能退出，新配置尚未生效。请在任务管理器中结束 node.exe，然后点击「重试」。', { port: prevPort }), { error: 'old instance still running' });
    return false;
  }
  // 再查新配置的端口上有没有别人（重新配置换了端口时，旧结论不作数）
  const clash = await managedPortClash();
  if (clash) { setRuntime('error', clash, { error: 'port in use' }); return false; }
  setRuntime('starting', t('正在准备工作空间与本地服务…'));
  await warmWorkspace().catch((error) => log('[workspace] warm failed: ' + error.message));
  const nodeRt = resolveNodeRuntime();
  // 本包自带的服务端组件：agent/server-run.mjs 只做环境导向（数据根、监听地址），再起 src/server.mjs。
  const entry = path.join(INSTALL_ROOT, 'agent', 'server-run.mjs');
  if (!serverLink.hasServerComponent(INSTALL_ROOT) || !fs.existsSync(nodeRt.command) || !fs.existsSync(entry)) {
    // 走到这里本机服务端是设置过的（没设置过的在 startBridgeNow 就去了向导），说「未安装」会让人以为数据也没了
    setRuntime('error', t('本机服务端的程序文件不完整，可能是上次更新未完成。请重新安装 Bridge 并勾选「同时在本机安装 Bridge 服务端」，现有数据将保留。'), { error: 'missing runtime or agent/server-run.mjs' });
    return false;
  }
  const env = { ...process.env };
  // 主进程自己的设备浏览器栈改过这几个变量（只给本进程用），别漏进服务端子进程
  for (const k of ['BRIDGE_DATA_ROOT', 'BRIDGE_DESKTOP_BROKER', 'BRIDGE_DESKTOP_CDP_PORT']) delete env[k];
  const spawned = spawn(nodeRt.command, [entry, '--no-open'], {
    cwd: INSTALL_ROOT,
    env: {
      ...env,
      ...nodeRt.extraEnv,
      // S10：没有调试端口了，CDP 走 broker 转发（服务端探 <broker>/json/version 认出新壳）
      BRIDGE_DESKTOP_BROKER: brokerUrl,
      BRIDGE_CLIENT_VERSION: currentVersion().version,
      // 告诉服务端它有托管方：控制台的「重启 / 空闲时重启」以退出码 75 退出，由壳立刻拉起（superviseManagedExit）。
      // server-run.mjs 原样透传环境，并以 bridge 的退出码退出。
      BRIDGE_SUPERVISED: 'desktop',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  bridgeProc = spawned;
  adoptedRuntime = false;
  const port = managedPort();   // server-run 同一个算法（BRIDGE_SERVER_PORT 优先，否则 config.port）
  ownRuntimePort = port;
  ownRuntimeStartedAt = Date.now();
  if (Number.isInteger(spawned.pid) && spawned.pid > 0) {
    ownedBridgePids.add(spawned.pid);
    armBridgeWatchdog(nodeRt, spawned.pid);
  }
  spawned.stdout.on('data', (chunk) => log('[bridge] ' + chunk.toString('utf8').trimEnd()));
  spawned.stderr.on('data', (chunk) => log('[bridge:err] ' + chunk.toString('utf8').trimEnd()));
  spawned.on('error', (error) => {
    ownedBridgePids.delete(spawned.pid);
    closeBridgeWatchdog(spawned.pid, true);
    const wasCurrent = bridgeProc === spawned;
    if (wasCurrent) bridgeProc = null;
    if (!isQuitting && wasCurrent) setRuntime('error', t('本地服务启动失败：{error}', { error: String(error.message) }));
  });
  spawned.on('exit', (code) => {
    ownedBridgePids.delete(spawned.pid);
    closeBridgeWatchdog(spawned.pid, true);
    const wasCurrent = bridgeProc === spawned;
    if (wasCurrent) bridgeProc = null;
    if (isQuitting || !wasCurrent) return;
    // 正等它让位装更新（S1-5，见 installUpdate）：接手去装，不按守护重拉
    if (serverExitedForInstall(code)) return;
    // 本包自带的服务端（managed）由壳守护：意外退出自动退避重启；连本机工程 / 远端不归壳管
    if (serverSpec().kind === 'managed') superviseManagedExit(code).catch((error) => log('[supervise] ' + error.message));
    else setRuntime('error', t('本地服务已退出（代码 {code}），请重试', { code: String(code ?? 'unknown') }));
  });
  // 子进程中途退了就别干等 45 秒：exit 处理（守护重启 / 报错）已经接手。
  // 端口上有应答还不够：得是这份配置起的 bridge（self）——刚好有别人抢在前面占了端口时，server-run 马上会以 3 退出，
  // 别先把别人的服务当成「已就绪」去种 cookie、拉公网访问。
  const ok = await waitForBridge(45000, {
    alive: () => bridgeProc === spawned,
    verify: async () => (await probeManagedPort(port).catch(() => ({}))).status === 'self',
  });
  if (ok) return true;
  if (bridgeProc !== spawned) return false;
  setRuntime('error', t('本地服务启动超时，请查看日志后重试'));
  return false;
}

// ── 本机服务端（managed）的守护 ─────────────────────────────────────────────
// 以前它寄生在壳上：崩了没人拉、只能等用户点重试。现在：
//   · 退出码 75 = 服务端自己请求重启（控制台「重启」/「空闲时重启」、更新后）：马上拉起，不算崩溃；
//   · 其它退出 = 意外：1s→2s→4s…最多 30s 退避重启；10 分钟内第 6 次就停下来报错并发系统通知，别无限拉；
//   · 跑稳 5 分钟以上的那次退出，之前的崩溃记录清零；
//   · 重启期间健康巡检不自动弹控制台、不抢焦点（serverRestarting）。
const SUPERVISE_REQUESTED_CODE = 75;
const SUPERVISE_WINDOW_MS = 10 * 60_000;
const SUPERVISE_MAX_CRASHES = 5;
const SUPERVISE_STABLE_MS = 5 * 60_000;
let superviseCrashes = [];
let superviseTimer = null;
let superviseRelaunching = false;   // 守护正在 launchOwnRuntime（它开头会 stopBridge，别把「重启中」标记清掉）
let serverRestarting = false;
let ownRuntimeStartedAt = 0;

function cancelManagedRestart() {
  if (superviseTimer) { clearTimeout(superviseTimer); superviseTimer = null; }
  serverRestarting = superviseRelaunching;
}

async function superviseManagedExit(code) {
  // server-run 的两种「不是崩溃、别重拉」（见 agent/server-run.mjs 头注释）：
  //   2 = 还没设置好 → startBridge 会把主窗口带回设置向导；3 = 端口被别的服务占着（launchOwnRuntime 先查过，这里兜竞态）
  if (code === 2 || code === 3) {
    cancelManagedRestart();
    if (code === 2) { startBridge().catch((error) => log('[supervise] ' + error.message)); return; }
    const port = Number(process.env.BRIDGE_SERVER_PORT || serverConfig().port || 8787);
    setRuntime('error', t('端口 {port} 已被其他程序占用。请在系统托盘的「本机服务端 › 重新配置…」中更换端口。', { port }));
    return;
  }
  // server-run 发现端口上已经是这份配置起的 bridge（上一个壳留下的实例）时不起第二个、以 0 退出：直接用它，不拉
  if (code === 0 && await probeBridge()) {
    log('[supervise] server-run 正常退出，端口上已有 bridge 在应答：沿用它（这个实例不归本壳守护）');
    // 记下来：之后重启 / 重新配置 / 控制台「停止」要按端口去停它（stopOwnRuntime），否则 stopBridge 对它是空操作
    adoptedRuntime = true;
    cancelManagedRestart();
    await managedBridgeBack();
    return;
  }
  const now = Date.now();
  const requested = code === SUPERVISE_REQUESTED_CODE;
  if (!requested) {
    if (ownRuntimeStartedAt && now - ownRuntimeStartedAt > SUPERVISE_STABLE_MS) superviseCrashes = [];
    superviseCrashes = superviseCrashes.filter((at) => now - at < SUPERVISE_WINDOW_MS);
    superviseCrashes.push(now);
    if (superviseCrashes.length > SUPERVISE_MAX_CRASHES) {
      cancelManagedRestart();
      log(`[supervise] 本机服务端 10 分钟内意外退出 ${superviseCrashes.length} 次（最后一次退出码 ${code}），停止自动重启`);
      setRuntime('error', t('本机服务端在 10 分钟内意外退出 {n} 次，已停止自动重启。请在服务控制台查看日志后重试。', { n: superviseCrashes.length }));
      try {
        if (Notification.isSupported()) {
          const note = new Notification({
            title: t('本机服务端反复退出'),
            body: t('已停止自动重启。点击打开服务控制台查看日志。'),
          });
          note.on('click', () => showConsoleWindow('服务端反复退出'));
          note.show();
        }
      } catch {}
      return;
    }
  }
  const delay = requested ? 300 : Math.min(30_000, 1000 * 2 ** (superviseCrashes.length - 1));
  serverRestarting = true;
  log(`[supervise] 本机服务端退出（${code ?? 'unknown'}${requested ? '，请求重启' : ''}），${delay}ms 后拉起`
    + (requested ? '' : `（10 分钟内第 ${superviseCrashes.length} 次）`));
  setRuntime('starting', requested
    ? t('本机服务端正在重启…')
    : t('本机服务端意外退出（{code}），将在 {s} 秒后自动重启…', { code: String(code ?? 'unknown'), s: Math.max(1, Math.round(delay / 1000)), n: Math.max(1, Math.round(delay / 1000)) }));
  if (superviseTimer) clearTimeout(superviseTimer);
  superviseTimer = setTimeout(async () => {
    superviseTimer = null;
    if (isQuitting || serverSpec().kind !== 'managed') { serverRestarting = false; return; }
    superviseRelaunching = true;
    try {
      const ok = await launchOwnRuntime();
      if (ok) {
        log('[supervise] 本机服务端已重新拉起');
        await managedBridgeBack();
      }
    } catch (error) {
      log('[supervise] 重新拉起失败：' + (error.stack || error.message));
    } finally {
      superviseRelaunching = false;
      if (!superviseTimer) serverRestarting = false;
    }
  }, delay);
  superviseTimer.unref?.();
}

// 守护重启成功 / 沿用端口上已有的实例之后：
//   · 这次启动还没收过尾（冷启动的 45 秒里服务端就退了一次：startBridge 已经按「没起来」返回，主窗口还停在
//     启动页 boot.html，cookie / 设备登记 / agent 轮询都没开）→ 补做 finishBridgeUp，主窗口切到服务端页面；
//   · 早就跑起来过 → 页面不重载：网页自己会重连总线；停在错误页上的由 onBridgeBack 拉回来（T6）。
async function managedBridgeBack() {
  if (!bridgeUpDone) {
    log('[supervise] 这次启动还没切到服务端页面，补做就绪收尾');
    await finishBridgeUp('managed');
    return;
  }
  setRuntime('ready', t('本地运行时已就绪'));
  onBridgeBack();
}

// 把本壳的原生浏览器宿主（WebContentsView broker，S10 起 CDP 也经它转发）告诉 bridge。
// 客户端/服务端形态 env 已直传，这是等价心跳；【附着形态】生产 bridge 由计划任务托管、
// env 传不进来，全靠这条注册——bridge/harness 的浏览器会话从此落进本窗口。
// 60s 心跳复注册覆盖 bridge 重启丢内存；旧版 bridge 没这路由 → 404 静默，无害。
// S10：cdpPort 恒为 0、proxy:true；还要调试端口的旧版 bridge 会回 400（退回无头浏览器，不坏）。
let hostRegTimer = null;
let hostRegFailing = false;   // 服务端不可达期间每分钟一条「注册失败」没有意义：只记第一次失败与恢复
async function registerBrowserHost(remove = false) {
  // 只有服务端就在这台电脑上时它才连得到本机回环上的 broker；远端服务端的浏览器在它自己那边。
  if (!brokerUrl || !isServerRole()) return;
  const token = String(serverConfig().token || '');
  try {
    await fetch(bridgeUrl().replace(/\/$/, '') + '/api/desktop/browser-host', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(remove ? { remove: true } : { cdpPort: 0, proxy: true, brokerUrl }),
      signal: AbortSignal.timeout(4000),
    });
    if (hostRegFailing && !remove) { hostRegFailing = false; log('[browser-host] 注册恢复'); }
  } catch (error) {
    if (remove || hostRegFailing) return;
    hostRegFailing = true;
    log('[browser-host] 注册失败（恢复前不再重复记录）：' + error.message);
  }
}

function startBrowserHostHeartbeat() {
  registerBrowserHost();
  if (hostRegTimer) return;
  hostRegTimer = setInterval(registerBrowserHost, 60_000);
  hostRegTimer.unref?.();
}

// 正在跑的 startBridge 有几个：向导「进入 bridge」/「取消」、连接页「返回」碰上一次还没跑完的启动时只回启动页等它，
// 别再起第二次——第二次的 launchOwnRuntime 会把第一次刚拉起的服务端杀掉重来，第一次再按「没起来」弹控制台。
let bridgeStarts = 0;
async function startBridge() {
  bridgeStarts += 1;
  try { return await startBridgeNow(); } finally { bridgeStarts -= 1; }
}

// 主窗口回启动页等一次正在进行的启动：就绪后 finishBridgeUp 会把它切到服务端页面
async function showBootPage() {
  if (win && !win.isDestroyed()) await win.loadFile(path.join(__dirname, 'boot.html'), { query: { lang: i18n.getLang() } }).catch(() => {});
}

async function startBridgeNow() {
  const kind = serverSpec().kind;
  if (!kind) {
    // 还没选服务器：回向导的「你好」（用这台电脑当服务器 / 连接已有的服务器；11-27 连接页并进了向导）
    setRuntime('idle', t('未连接服务器'));
    pauseServerWatch();
    if (win && !win.isDestroyed() && !onWizardPage()) await win.loadFile(path.join(__dirname, 'server-setup.html'), { query: { lang: i18n.getLang() } }).catch(() => {});
    return false;
  }
  // 本机服务端还没设置好（向导里写配置失败后从托盘 / 启动页点了重试、配置文件被删了）：回设置向导，
  // 别让 server-run 按默认值悄悄初始化、把用户在向导里填的东西丢掉（S7）
  if (kind === 'managed' && !isServerInitialized()) {
    setRuntime('idle', t('等待初始化'));
    pauseServerWatch();
    if (win && !win.isDestroyed() && !onWizardPage()) await win.loadFile(path.join(__dirname, 'server-setup.html'), { query: { lang: i18n.getLang() } }).catch(() => {});
    return false;
  }
  // 用户 / 托盘 / 控制台主动（重新）启动：守护的崩溃计数从头来
  if (kind === 'managed') superviseCrashes = [];
  bridgeUpDone = false;
  const up = kind === 'remote' ? await connectRemoteBridge() : kind === 'attach' ? await attachHostBridge() : await launchOwnRuntime();
  if (!up) {
    startHealthWatch();
    // 本机服务端刚退出、守护已经排上自动重启：启动页上有倒计时，别抢焦点弹控制台（T7）。
    // 拉起来以后由守护补做下面 finishBridgeUp 的收尾（superviseManagedExit）。
    // 这次启动是被后来的一次（向导里保存了新配置）顶掉的：结果由后来那次说了算，也别弹。
    if (serverRestarting || bridgeStarts > 1) return false;
    // 服务起不来时，能管服务的界面必须自己到场：网页控制台此刻根本加载不出来。
    if (!SMOKE_MODE && autoConsolePopup()) showConsoleWindow('服务未就绪');
    return false;
  }
  // 守护在这期间已经替这次启动收过尾（server-run 发现端口上已有实例、沿用它）：不再切第二次
  if (bridgeUpDone) return true;
  return finishBridgeUp(kind);
}

// 服务端页面的第一帧是开机入场「穿月」的首帧：暖墨底 + 月桥标记（web/index.html 的 #boot-cover，同一个大小与位置）。
// 切过去之前先把本地页淡成同一个画面，切换那一下画面不变，接着就是入场演出。
const BOOT_INK = '#0f0e0c';
const BOOT_COVER_JS = `(() => {
  const u = Math.min(innerWidth, innerHeight) < 600 ? 1.9 : 1.7, S = 108 * u, m = -54 * u + 'px';
  const c = document.createElement('div');
  c.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:${BOOT_INK};opacity:0;transition:opacity .24s cubic-bezier(.4,0,.2,1);pointer-events:none';
  c.innerHTML = '<svg viewBox="0 0 108 108" width="' + S + '" height="' + S + '" style="position:absolute;left:50%;top:50%;margin:' + m + ' 0 0 ' + m + '">'
    + '<defs><linearGradient id="bcr" x1="0" y1="55" x2="0" y2="75.4" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#F3EEE4" stop-opacity=".58"/><stop offset="1" stop-color="#F3EEE4" stop-opacity=".12"/></linearGradient></defs>'
    + '<g fill="none" stroke="#F3EEE4"><path d="M35 55A19 19 0 0 1 73 55" stroke-width="7.4"/><path d="M23 55H85" stroke-width="2.2" stroke-linecap="round"/>'
    + '<path d="M72.651 58.625A19 19 0 0 1 35.349 58.625" stroke="url(#bcr)" stroke-width="2.8" stroke-linecap="round"/></g></svg>';
  document.documentElement.appendChild(c);
  requestAnimationFrame(() => requestAnimationFrame(() => { c.style.opacity = '1'; }));
})()`;

// 主窗口从本地页（启动页 / 设置向导）切到服务端页面：先淡成入场首帧（见 BOOT_COVER_JS），再切。
async function switchMainToBridge() {
  if (!win || win.isDestroyed()) return;
  try {
    // 两页之间若有空白帧，露出来的也是同一个暖墨
    win.setBackgroundColor(BOOT_INK);
    await win.webContents.executeJavaScript(BOOT_COVER_JS);
    await new Promise((resolve) => setTimeout(resolve, 280));
  } catch { /* 页面可能已经不在，直接切 */ }
  try {
    await win.loadURL(bridgeUrl());
  } catch (error) {
    // 切过去的半路又被别的导航顶掉（比如刚好点了托盘「重新配置…」）：不算服务出错，让后来的那次导航说了算
    if (error?.code === 'ERR_ABORTED' || error?.errno === -3) { log('[window] 切到服务端页面时被新的导航打断：' + error.message); return; }
    throw error;
  }
  // 附着形态下 bridge 可能几十 ms 就绪：loadURL 会在 boot.html 首帧绘制前打断它，
  // 'ready-to-show' 从此不再触发、win.show() 永远等不到——主页载好后兜底亮窗。
  // 静默自启同样跳过兜底：窗口留在托盘里，Quick Ask 预热照常。
  if (!SMOKE_MODE && !silentStart && !win.isDestroyed() && !win.isVisible()) win.show();
}

// 服务就绪后的收尾：种登录 cookie、登记设备、健康巡检、长任务轮询，主窗口从启动页切到服务端页面。
// startBridge 的成功路径与守护重启成功（这次启动还没走到这一步，比如冷启动的 45 秒里服务端崩过一次）共用。
let bridgeUpDone = false;   // 本次 startBridge 以来有没有走过 finishBridgeUp
async function finishBridgeUp(kind = serverSpec().kind) {
  bridgeUpDone = true;
  // 服务端形态带 token 鉴权（要接待局域网设备，开不了 NO_AUTH）。本机窗口
  // 直接由主进程把 bridge_auth cookie 种进会话——用户在自己电脑上永远不用贴令牌。
  if (isServerRole()) {
    const token = serverConfig().token || '';
    if (token) {
      await win?.webContents.session.cookies.set({
        url: bridgeUrl(), name: 'bridge_auth', value: encodeURIComponent(token),
      }).catch((error) => log('[auth] cookie set failed: ' + error.message));
      // #90：以前这里把同一张 admin 票也种进 agent 浏览器的分区（「面板里打开 app 自己的页面不至于要重新登录」）——
      // 结果是 agent 驱动的内置浏览器带着 admin 身份，点开回环上的 bridge 页就能以 admin 调任意接口。不再种；
      // 已经种过的删掉（升级前的 profile 里还留着）。要看 app 自己的页面，走主窗口。
      try {
        await session.fromPartition(AGENT_BROWSER_PARTITION).cookies.remove(bridgeUrl(), 'bridge_auth');
      } catch (error) { log('[auth] agent-partition cookie cleanup failed: ' + error.message); }
    }
  }
  setRuntime('ready', kind === 'remote' ? t('已连接 {origin}', { origin: serverOrigin() }) : isAttach() ? t('本机 Bridge 服务已就绪') : t('本地运行时已就绪'));
  macWindows.onWindowsChanged();
  onBridgeBack({ reload: false });   // 下面马上整页 loadURL，不用它再拉一次
  startBrowserHostHeartbeat();
  // 这台电脑当设备：登录了就登记、连上设备通道（还没登录时，网页登录成功后会调 device.refresh）
  startDeviceRegistration();
  startHealthWatch();  // 服务掉线时把壳原生控制台请出来（网页控制台那时已经不在了）
  startAgentWatch();   // 长任务：通知 / 任务栏角标 / 跑活时不让系统睡
  // 远端服务端支持哪些桌面能力：头一回连这个地址要等它问完（主窗口要不要 frameless 得在切过去之前定）；
  // 记过的照记下的先走，后台再问一次，变了（服务端升级 / 换成了别的服务端）再换窗
  if (kind === 'remote') {
    const pending = refreshServerCaps();
    if (!serverCaps.cached(clientConfig(), serverOrigin())) await pending;
  }
  if (onWizardPage()) {
    // S6：本机服务端的设置向导还在（启动进度 → 公网访问 → 完成页，或重新配置的编辑页）：页面不换，令牌和地址留给人抄，
    // 正在填的不被冲掉，等页面上点「进入 bridge」/「取消」（server:enter → switchMainToBridge）。
  } else {
    await switchMainToBridge();
  }
  // Quick Ask 浮窗预热：错开主窗首屏水合与动画峰值，仅在快捷键启用时静默预热。
  if (!SMOKE_MODE) setTimeout(warmQuickWindow, 3500).unref?.();
  return true;
}

// 问一次远端服务端的能力（server-caps.cjs），记进 client.json；跟主窗口现在的形态对不上就换窗。
// 问不到（网络抖动 / 5xx）什么都不动，沿用记下的。
async function refreshServerCaps() {
  const origin = serverOrigin();
  if (!origin || serverSpec().kind !== 'remote') return;
  const got = await serverCaps.probe(origin, (url, init) => originFetch(origin, url, init)).catch(() => null);
  if (!got || origin !== serverOrigin()) return;   // 问的半路换了服务器：结果不归它
  if (!serverCaps.same(serverCaps.cached(clientConfig(), origin), got.caps)) {
    log(`[caps] ${origin} 的桌面能力（${got.source}）：${serverCaps.KEYS.filter((k) => got.caps[k]).join(' ') || '只有网页'}`);
  }
  updateConfigFile(CONFIG_PATH, {}, (cfg) => serverCaps.remember(cfg, origin, got), '[caps] 记服务端能力失败');
  // 没有快问页的服务端：预热好的浮窗是一张 404，收掉
  if (!got.caps.quick && quickWin && !quickWin.isDestroyed()) quickWin.destroy();
  if (WCO_ENABLED && win && !win.isDestroyed() && winWco !== got.caps.wco) await recreateMainWindow(got.caps.wco ? '服务端会自绘标题栏' : '服务端不会自绘标题栏');
}

// frameless 与否只能建窗时定：服务端能力变了（头一回连上 Muse 这类只有网页的服务端 / 服务端升级出了自绘标题栏）只好换一只主窗口。
// 位置大小先落盘，新窗口照原样恢复、沿用可见性；停在服务端页面上的直接载回那一页。挂着的浏览器视图停回 renderHost，
// 新页面载好自己会再挂。
async function recreateMainWindow(reason) {
  const old = win;
  if (!old || old.isDestroyed()) return;
  log('[window] 换主窗口：' + reason);
  pageWinMgr?.closeAll('主窗口形态切换');
  const visible = old.isVisible() && !old.isMinimized();
  let url = '';
  try { url = old.webContents.getURL(); } catch {}
  saveWindowState();
  hideBrowserViews();
  win = null;
  try { old.destroy(); } catch {}
  createWindow({ show: visible, url: sameServerOrigin(url) ? url : '' });
}

function sanitizeBounds(raw) {
  const area = win?.getContentBounds() || { width: 1200, height: 800 };
  const x = Math.max(0, Math.min(area.width, Math.round(Number(raw?.x) || 0)));
  const y = Math.max(0, Math.min(area.height, Math.round(Number(raw?.y) || 0)));
  const width = Math.max(1, Math.min(area.width - x, Math.round(Number(raw?.width) || 1)));
  const height = Math.max(1, Math.min(area.height - y, Math.round(Number(raw?.height) || 1)));
  return { x, y, width, height };
}

// 屏幕外渲染宿主（懒建）。show:true 是关键——不 show 的窗口子视图不渲染；
// 挪到屏幕外 + 禁用遮挡剔除（app 启动开关）后用户看不见但持续合成。
function ensureRenderHost() {
  if (renderHost && !renderHost.isDestroyed()) return renderHost;
  renderHost = new BrowserWindow({
    width: 1280, height: 900, x: RENDER_HOST_OFFSET, y: 0,
    show: true, frame: false, skipTaskbar: true, focusable: false, minimizable: false,
    // 从任务栏/Alt-Tab 里也藏掉，别打扰用户。
    webPreferences: { offscreen: false },
  });
  renderHost.setIgnoreMouseEvents(true);
  // 万一被系统挪动，钉死在屏幕外。
  renderHost.on('move', () => { try { renderHost.setPosition(RENDER_HOST_OFFSET, 0); } catch {} });
  return renderHost;
}

// ── agent 视图的几何与 DPR：设备指标覆盖，zoom 恒 1（2026-10-26 起）────────────────
// 以前靠 setZoomFactor 把逻辑视口缩进面板（CSS 视口 = 控件尺寸 / zoom），三个毛病都是它带来的：
//  ① 控件宽高取整、zoom 没跟着取整，innerWidth 差 1~2px（裸 Electron 实测 42 组里 9 组，374×812、1920×1081），
//     断点正好卡在 375 这种值时媒体查询判错；
//  ② Chromium 的 zoom 下限 25%：455 宽的面板放 1920 视口只剩 1820×1024；
//  ③ zoom 按 host 同 session 共享，跨站后继承别的面板的缩放，DPR 还被乘成 0.53 这种真机不存在的值。
// 现在 = CDP Emulation.setDeviceMetricsOverride{width/height = 逻辑视口, deviceScaleFactor = 期望 DPR,
// scale = 画面缩进控件的比例}：布局恒等于逻辑视口、DPR 恒等于期望值，画面整块缩放，与旧画面一模一样
// （裸 Electron 96 组随机面板×视口：尺寸零偏差、原生点击坐标零偏差，3840×2160 放进 300 宽面板照样精确）。
// 代价：CDP 的鼠标/触摸坐标按控件像素算，cdp-proxy 替客户端乘上 scale（见 inputScale）；
// 覆盖归壳独有，客户端发来的 setDeviceMetricsOverride 由 cdp-proxy 吞掉，DPR 走 PUT viewport {dpr}。
const RENDER_HOST_MAX = { width: 3000, height: 2200 };

// 视图期望的 DPR：agent 指定过就用指定值，否则跟随它所在窗口的显示器（停靠时按主窗那块屏——用户看到的就是它）。
function viewDpr(entry) {
  if (entry.wantDpr > 0) return entry.wantDpr;
  // 同层（离屏）视图：纹理分辨率在创建时按主窗那块屏定死（offscreen.deviceScaleFactor），页面 DPR 跟它一致
  if (entry.layered) return entry.dsf || 1;
  const holder = entry.parent === 'device' && deviceBrowserWin && !deviceBrowserWin.isDestroyed() ? deviceBrowserWin
    : win && !win.isDestroyed() ? win : null;
  try {
    const { screen } = require('electron');
    return (holder ? screen.getDisplayMatching(holder.getBounds()) : screen.getPrimaryDisplay()).scaleFactor || 1;
  } catch { return 1; }
}

// 把逻辑视口 + DPR + 画面比例落到视图上。debugger 由壳常驻附着（cdp-proxy 复用同一附着、断开时不再 detach）。
// 同参数不重发：面板平移时 mount 每帧都会来。force = 导航后 / 重新附着后补发。
function applyViewMetrics(entry, scale, force = false) {
  const contents = entry.contents;
  if (!contents || contents.isDestroyed()) return;
  // 视图还没提交过第一个页面就发设备指标覆盖，会把 Electron 42 的主进程整个弄崩（裸 Electron 复现，2026-10-26）。
  // 先记下比例，首次 did-navigate / did-finish-load 时补发（见 prepareBrowserView）。
  if (!entry.ready) { entry.scale = Math.min(4, Math.max(0.02, Number(scale) || 1)); return; }
  const params = {
    width: entry.logicalW || 1280,
    height: entry.logicalH || 900,
    deviceScaleFactor: viewDpr(entry),
    mobile: false,   // 触屏走 setTouchEmulationEnabled；mobile:true 会打开 viewport-meta 语义，没 meta 的页面按 980px 重排
    scale: Math.min(4, Math.max(0.02, Number(scale) || 1)),
  };
  entry.scale = params.scale;
  const key = JSON.stringify(params);
  if (!force && entry.metricsKey === key) return;
  entry.metricsKey = key;
  try { if (contents.getZoomFactor() !== 1) contents.setZoomFactor(1); } catch { /* 已销毁 */ }
  const dbg = contents.debugger;
  try {
    if (!dbg.isAttached()) {
      dbg.attach('1.3');
      dbg.once('detach', () => { entry.metricsKey = ''; });   // 被别的东西摘掉了：下次一定重发
    }
  } catch (error) { entry.metricsKey = ''; log('[browser] debugger 附着失败：' + error.message); return; }
  dbg.sendCommand('Emulation.setDeviceMetricsOverride', params).catch((error) => {
    entry.metricsKey = '';
    log('[browser] 设备指标覆盖失败：' + error.message);
  });
}

// 停靠尺寸 = 逻辑视口本身（scale 1，agent 截图 1:1）；超过停靠窗口上限才整体缩小（布局不变）。
function viewportBox(entry) {
  const logicalW = entry.logicalW || 1280;
  const logicalH = entry.logicalH || 900;
  const scale = Math.min(1, RENDER_HOST_MAX.width / logicalW, RENDER_HOST_MAX.height / logicalH);
  return { width: Math.max(1, Math.round(logicalW * scale)), height: Math.max(1, Math.round(logicalH * scale)), scale };
}

// 把视图停到 renderHost（持续渲染）。这是「隐藏」的正解：不是 setVisible(false)。
function parkToRenderHost(entry) {
  if (entry.layered) { layoutLayered(entry); return; }   // 离屏渲染本就持续出帧，无处可停
  const host = ensureRenderHost();
  const { scale, ...box } = viewportBox(entry);
  try {
    if (entry.parent === 'main' && win && !win.isDestroyed()) win.contentView.removeChildView(entry.view);
    else if (entry.parent === 'device' && deviceBrowserWin && !deviceBrowserWin.isDestroyed()) deviceBrowserWin.contentView.removeChildView(entry.view);
    else if (entry.parent === 'host') {
      // 已在 host：仍要跟随逻辑视口的变化重新量一次。
      entry.view.setBounds({ x: 0, y: 0, ...box });
      growRenderHost(host, box);
      applyViewMetrics(entry, scale);
      return;
    }
    host.contentView.addChildView(entry.view);
    entry.view.setVisible(true);
    entry.view.setBounds({ x: 0, y: 0, ...box });
    growRenderHost(host, box);
    entry.parent = 'host';
    applyViewMetrics(entry, scale);
  } catch { /* view 可能刚销毁 */ }
}

// 停靠窗口比视图小 → 视图被窗口裁掉，远端直播与 agent 截图就会缺一块。按需长大。
function growRenderHost(host, box) {
  try {
    const [w, h] = host.getSize();
    const nw = Math.min(RENDER_HOST_MAX.width, Math.max(w, box.width));
    const nh = Math.min(RENDER_HOST_MAX.height, Math.max(h, box.height));
    if (nw !== w || nh !== h) host.setSize(nw, nh);
  } catch { /* 窗口刚销毁 */ }
}

function detachBrowserView(entry) {
  if (entry.layered) { entry.sinks?.clear(); entry.parent = null; return; }
  try {
    const host = entry.parent === 'host' ? renderHost : entry.parent === 'main' ? win : entry.parent === 'device' ? deviceBrowserWin : null;
    if (host && !host.isDestroyed()) host.contentView.removeChildView(entry.view);
  } catch {}
  entry.parent = null;
}

function prepareBrowserView(view, targetId, tag = 'server', layered = false) {
  const contents = view.webContents;
  const proxy = () => cdpProxies[tag];
  view.setBackgroundColor('#ffffff');
  contents.setWindowOpenHandler(({ url }) => {
    // 多标签由 bridge 工具条显式管理；网页 target=_blank 在当前 target 打开，
    // 避免产生一个 UI/agent 都不知道的游离窗口。
    contents.loadURL(url).catch(() => {});
    return { action: 'deny' };
  });
  contents.on('destroyed', () => {
    const hit = browserViews.get(targetId);
    if (hit) detachBrowserView(hit);
    browserViews.delete(targetId);
    if (mountedTarget === targetId) mountedTarget = '';
    proxy()?.notifyTarget('destroyed', { id: targetId }); // S10：浏览器级端点报销毁、断开这个页面的 CDP 连接
    if (deviceShownTarget === targetId) { deviceShownTarget = ''; showLatestDeviceTarget(); }
  });
  // S10：标题 / 地址变化报给 broker 浏览器级端点（客户端的标签标题靠它）
  const changed = () => {
    try { proxy()?.notifyTarget('changed', { id: targetId, title: contents.getTitle(), url: contents.getURL() }); } catch { /* 已销毁 */ }
    if (tag === 'device') updateDeviceBrowserTitle();
  };
  contents.on('page-title-updated', changed);
  contents.on('did-navigate-in-page', changed);
  // 导航之后补发一次设备指标覆盖：跨进程导航换了渲染进程，zoom 也可能被分区里按 host 存的值带偏。
  const settled = () => {
    const hit = browserViews.get(targetId);
    if (!hit) return;
    hit.ready = true;
    applyViewMetrics(hit, hit.scale ?? 1, true);
    hit.input?.start();
  };
  contents.on('did-navigate', () => { changed(); settled(); });
  contents.once('did-finish-load', settled);   // about:blank 不一定报 did-navigate
  const entry = { view: layered ? null : view, contents, parent: null, logicalW: 1280, logicalH: 900, tag };
  if (layered) Object.assign(entry, {
    layered: true, osrWin: view, dsf: view.__dsf || 1, sinks: new Map(), pending: null, inflight: false,
    fps: 60, lastCdpAt: Date.now(), screencasting: false, idleFpsTimer: null,
  });
  browserViews.set(targetId, entry);
  if (layered) {
    wireLayered(entry, targetId);
    scheduleLayeredIdleCheck(entry);
  }
  // 出生即停靠 renderHost：从创建到首次挂面板之间，远端/agent 也能拿到诚实帧（同层视图：按逻辑视口定尺寸）。
  parkToRenderHost(entry);
  return entry;
}

async function createBrowserTarget(url = 'about:blank', tag = 'server') {
  if (!win || win.isDestroyed()) throw new Error('window unavailable');
  if (LAYERED_BROWSER) return createLayeredTarget(url, tag);
  const view = new WebContentsView({ webPreferences: {
    partition: AGENT_BROWSER_PARTITION,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    spellcheck: true,
    // target 隐藏时 agent 仍可能在跑页面脚本；生命周期由 browser pool 自己回收。
    backgroundThrottling: false,
  } });
  const targetId = view.webContents.getOrCreateDevToolsTargetId();
  prepareBrowserView(view, targetId, tag);
  cdpProxies[tag]?.notifyTarget('created', { id: targetId, title: '', url: String(url || 'about:blank') });
  if (tag === 'device') noteDeviceTarget(targetId);
  try {
    await view.webContents.loadURL(url || 'about:blank');
  } catch (error) {
    // S10 顺手：加载失败时调用方拿不到 id（回 500），这个视图就永远没人关——以前一直漏到 app 退出。当场关掉。
    closeBrowserTarget(targetId);
    throw error;
  }
  return targetId;
}

function closeBrowserTarget(targetId) {
  const entry = browserViews.get(targetId);
  if (!entry) return false;
  if (mountedTarget === targetId) mountedTarget = '';
  // close 可能同步触发 destroyed；Map 必须在那一刻仍可查，回调才能从 renderHost
  // 脱下视图。若 Electron 没触发回调，finally 再兜底做同一份清理。
  try {
    if (entry.layered) { if (!entry.osrWin.isDestroyed()) entry.osrWin.destroy(); }
    else entry.contents.close({ waitForBeforeUnload: false });
  } catch {
    detachBrowserView(entry);
  } finally {
    const hit = browserViews.get(targetId);
    if (hit) detachBrowserView(hit);
    browserViews.delete(targetId);
  }
  return true;
}

// ── 同层浏览器：离屏页面 + 共享纹理 → 渲染进程画布（见 LAYERED_BROWSER 处的总说明）──────────
// 每个 target 一扇不显示的离屏窗口（offscreen.useSharedTexture）。窗口内容尺寸 = 逻辑视口，
// deviceScaleFactor = 主窗那块屏的缩放（纹理按它出，画进面板才清楚）；几何仍由设备指标覆盖钉死（scale 恒 1）。
async function createLayeredTarget(url, tag) {
  let dsf = 1;
  try {
    const { screen } = require('electron');
    dsf = screen.getDisplayMatching(win.getBounds()).scaleFactor || 1;
  } catch { /* 拿不到按 1 */ }
  dsf = Math.min(4, Math.max(1, dsf));
  const osrWin = new BrowserWindow({
    show: false, frame: false, useContentSize: true, width: 1280, height: 900,
    skipTaskbar: true, backgroundColor: '#ffffff',
    webPreferences: {
      partition: AGENT_BROWSER_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
      backgroundThrottling: false,
      offscreen: { useSharedTexture: true, deviceScaleFactor: dsf },
    },
  });
  osrWin.__dsf = dsf;
  try { osrWin.webContents.setFrameRate(60); } catch { /* 老版本 */ }
  const targetId = osrWin.webContents.getOrCreateDevToolsTargetId();
  prepareBrowserView(osrWin, targetId, tag, true);
  cdpProxies[tag]?.notifyTarget('created', { id: targetId, title: '', url: String(url || 'about:blank') });
  if (tag === 'device') noteDeviceTarget(targetId);
  try {
    await osrWin.webContents.loadURL(url || 'about:blank');
  } catch (error) {
    closeBrowserTarget(targetId);
    throw error;
  }
  return targetId;
}

// 离屏窗口内容尺寸跟逻辑视口走，再补发设备指标覆盖（scale 恒 1：画面缩放交给画布的 object-fit）
function layoutLayered(entry) {
  const w = Math.max(1, Math.round(entry.logicalW || 1280));
  const h = Math.max(1, Math.round(entry.logicalH || 900));
  try {
    if (!entry.osrWin.isDestroyed()) {
      const [cw, ch] = entry.osrWin.getContentSize();
      if (cw !== w || ch !== h) entry.osrWin.setContentSize(w, h);
    }
  } catch { /* 已销毁 */ }
  applyViewMetrics(entry, 1);
}

function wireLayered(entry, targetId) {
  const contents = entry.contents;
  contents.on('paint', (event) => onLayeredPaint(entry, targetId, event));
  contents.on('cursor-changed', (_e, type) => {
    for (const sink of entry.sinks.values()) {
      try { if (!sink.wc.isDestroyed()) sink.wc.send('browser:cursor', targetId, String(type || 'default')); } catch { /* 窗口刚关 */ }
    }
  });
  wireSelectPicker(contents);
  entry.input = createLayeredInput({ contents, log, size: () => ({ width: entry.logicalW || 1280, height: entry.logicalH || 900 }) });
  // 输入那边也会附着 debugger，applyViewMetrics 就不一定有机会挂它自己的那次性监听
  contents.debugger.on('detach', () => { entry.metricsKey = ''; });
  contents.once('destroyed', () => {
    if (entry.idleFpsTimer) { clearTimeout(entry.idleFpsTimer); entry.idleFpsTimer = null; }
    try { entry.pending?.release(); } catch { /* 已释放 */ }
    entry.pending = null;
    entry.sinks.clear();
  });
}

// 离屏浏览器帧率自适应：有面板在看、正在远端 screencast 直播或近期有 CDP 指令操作时满帧 60fps；
// 完全藏在后台无人观看且无 CDP 活动超过 12s 时降到 1fps 保活，消除后台网页无限动画与纹理导入空转。
const LAYERED_CDP_ACTIVE_MS = 12_000;
function syncLayeredFrameRate(entry) {
  if (!entry || !entry.layered || !entry.contents || entry.contents.isDestroyed()) return;
  const active = entry.sinks.size > 0
    || Boolean(entry.screencasting)
    || (Date.now() - (entry.lastCdpAt || 0) < LAYERED_CDP_ACTIVE_MS);
  const want = active ? 60 : 1;
  if (entry.fps === want) return;
  entry.fps = want;
  try { entry.contents.setFrameRate(want); } catch {}
}
function scheduleLayeredIdleCheck(entry) {
  if (!entry || !entry.layered) return;
  if (entry.idleFpsTimer) { clearTimeout(entry.idleFpsTimer); entry.idleFpsTimer = null; }
  if (entry.sinks.size > 0 || entry.screencasting) {
    syncLayeredFrameRate(entry);
    return;
  }
  const elapsed = Date.now() - (entry.lastCdpAt || 0);
  const delay = Math.max(2000, LAYERED_CDP_ACTIVE_MS - elapsed + 50);
  entry.idleFpsTimer = setTimeout(() => {
    entry.idleFpsTimer = null;
    syncLayeredFrameRate(entry);
  }, delay);
  entry.idleFpsTimer.unref?.();
}
function noteLayeredCdpActivity(targetId, method) {
  const entry = browserViews.get(String(targetId || ''));
  if (!entry || !entry.layered) return;
  if (method === 'Page.startScreencast') entry.screencasting = true;
  else if (method === 'Page.stopScreencast') entry.screencasting = false;
  entry.lastCdpAt = Date.now();
  syncLayeredFrameRate(entry);
  scheduleLayeredIdleCheck(entry);
}

function onLayeredPaint(entry, targetId, event) {
  // 弹出层的小纹理不进整页画面，也不计数：补帧那边靠计数判断整页有没有画出来
  if (isPopupTexture(event?.texture)) { try { event.texture.release(); } catch {} return; }
  const st = entry.stats || (entry.stats = { paint: 0, noTex: 0, sent: 0, err: 0 });
  st.paint++;
  const tex = event?.texture;
  if (!tex) { st.noTex++; return; }
  // 没有任何画布在看：立刻还回纹理池（离屏页面照样在渲染，远端直播 / agent 截图走 CDP 不受影响）
  if (!entry.sinks.size) { try { tex.release(); } catch {} return; }
  // 只留最新一帧：上一帧还在路上就把排队的旧帧换掉，渲染进程慢了也不会越积越多
  if (entry.pending) { try { entry.pending.release(); } catch {} }
  entry.pending = tex;
  pumpLayered(entry, targetId);
}

async function pumpLayered(entry, targetId) {
  if (entry.inflight) return;
  entry.inflight = true;
  try {
    while (entry.pending) {
      const tex = entry.pending;
      entry.pending = null;
      const sinks = [...entry.sinks.values()];
      if (!sinks.length) { try { tex.release(); } catch {} continue; }
      let imported;
      try {
        imported = sharedTexture.importSharedTexture({ textureInfo: tex.textureInfo, allReferencesReleased: () => { try { tex.release(); } catch {} } });
      } catch (error) {
        try { tex.release(); } catch {}
        log('[browser] 纹理导入失败：' + error.message);
        continue;
      }
      const meta = { targetId, vw: entry.logicalW || 1280, vh: entry.logicalH || 900 };
      await Promise.all(sinks.map(async (sink) => {
        try {
          if (sink.wc.isDestroyed()) throw new Error('gone');
          await sharedTexture.sendSharedTexture({ frame: sink.wc.mainFrame, importedSharedTexture: imported }, meta);
          sink.fails = 0;
          if (entry.stats) entry.stats.sent++;
        } catch (error) {
          // 页面刚重载 / 关掉，接收端还没注册：连错几次就当它走了；告诉那一页，它下一轮会重新订阅
          if (!sink.warned) { sink.warned = true; log('[browser] 画面送不到渲染进程：' + (error?.message || error)); }
          if (++sink.fails >= 3) {
            entry.sinks.delete(sink.wc.id);
            try { if (!sink.wc.isDestroyed()) sink.wc.send('browser:sink-dropped', targetId); } catch { /* 窗口刚关 */ }
          }
        }
      }));
      try { imported.release(); } catch {}
    }
  } finally { entry.inflight = false; }
}

// 谁能收画面 / 发输入：主窗、独立分页窗口（面板）与「这台电脑上的浏览器」窗口里的画布页。别的窗口（Quick Ask、卡片窗、对话窗）一概不认。
function layeredSinkKind(sender) {
  if (win && !win.isDestroyed() && sender === win.webContents) return 'main';
  if (pageWinMgr?.ownsWebContents(sender)) return 'page';
  if (deviceBrowserWin && !deviceBrowserWin.isDestroyed() && sender === deviceBrowserWin.webContents) return 'device';
  return '';
}

const hookedSinkOwners = new WeakSet();
function hookSinkOwner(wc) {
  if (hookedSinkOwners.has(wc)) return;
  hookedSinkOwners.add(wc);
  // 页面换了（重载 / 导航 / 关窗）：它的画布都没了，这扇窗口订的所有 target 一并退订
  const drop = () => {
    for (const [id, entry] of browserViews) {
      if (!entry.layered || !entry.sinks.delete(wc.id)) continue;
      if (!entry.sinks.size) { entry.parent = null; scheduleLayeredIdleCheck(entry); }
      if (mountedTarget === id && !entry.sinks.size) mountedTarget = '';
    }
  };
  wc.on('did-navigate', drop);
  wc.once('destroyed', drop);
}

// preload 报：targetId 的画布在这扇窗口里看得见 / 看不见了（on），顺带面板要的逻辑视口
function setLayeredSink(sender, payload) {
  const kind = layeredSinkKind(sender);
  if (!kind) return { ok: false, error: 'forbidden' };
  const targetId = String(payload?.targetId || '');
  const entry = browserViews.get(targetId);
  if (!entry || !entry.layered) return { ok: false, error: 'target not found' };
  const vp = payload?.viewport;
  const vw = Math.round(Number(vp?.width) || 0);
  const vh = Math.round(Number(vp?.height) || 0);
  if (vw > 0 && vh > 0 && vw <= 8000 && vh <= 8000 && (vw !== entry.logicalW || vh !== entry.logicalH)) {
    entry.wantVp = { width: vw, height: vh };
    entry.logicalW = vw; entry.logicalH = vh;
    layoutLayered(entry);
  }
  if (payload?.on) {
    const had = entry.sinks.has(sender.id);
    if (!had) entry.sinks.set(sender.id, { wc: sender, kind, fails: 0 });
    hookSinkOwner(sender);
    syncLayeredFrameRate(entry);
    entry.parent = kind;
    if (kind === 'main') mountedTarget = targetId;
    if (!entry.focusEmu) {
      entry.focusEmu = true;
      // 离屏页面没有真焦点：让它一直当自己有焦点（光标闪烁、:focus、键盘事件都按正常页面走）
      layeredCdp(entry, 'Emulation.setFocusEmulationEnabled', { enabled: true });
    }
    // 新画布要一帧完整画面，别等页面自己下次重绘
    // 订阅后叫醒页面交一帧；3 秒还没送到画面就记一笔（排查「画布一直空着」用）
    if (!had) {
      entry.stats = { paint: 0, noTex: 0, sent: 0, err: 0 };
      kickLayered(entry);
      setTimeout(() => {
        const st = entry.stats || {};
        if (st.sent > 0 || !entry.sinks.has(sender.id)) return;   // 正常出帧 / 已退订：不记
        let painting = '?';
        try { painting = String(entry.contents.isPainting()); } catch {}
        log(`[browser] 同层画布 3 秒没收到画面 ${targetId.slice(0, 8)}（${kind}）：出帧 ${st.paint}、无纹理 ${st.noTex}，painting=${painting}，视口 ${entry.logicalW}×${entry.logicalH}`);
      }, 3000);
    }
  } else {
    entry.sinks.delete(sender.id);
    if (!entry.sinks.size) { entry.parent = null; scheduleLayeredIdleCheck(entry); }
    else {
      const kinds = [...entry.sinks.values()].map((x) => x.kind);
      entry.parent = kinds.includes('main') ? 'main' : kinds.includes('page') ? 'page' : 'device';
    }
    if (mountedTarget === targetId && entry.parent !== 'main') mountedTarget = '';
  }
  return { ok: true, vw: entry.logicalW, vh: entry.logicalH, dpr: viewDpr(entry) };
}

// 叫离屏页面马上交一帧。页面静止一阵之后合成器就不出帧了，invalidate() 叫不醒它（实测：加载完静止 6 秒再挂面板，
// invalidate 后 0 帧）；停一下再开绘制（stopPainting/startPainting）必出一帧、不碰页面也不碰 CDP。
// 万一仍没帧，再用 CDP 画一个透明的 1px 高亮兜底（同样实测有效）。
async function kickLayered(entry) {
  const painted = () => (entry.stats ? entry.stats.paint : 0);
  const waitPaint = async (ms) => {
    const n0 = painted(); const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (painted() > n0) return true; await new Promise((r) => setTimeout(r, 16)); }
    return false;
  };
  try { entry.contents.stopPainting(); entry.contents.startPainting(); } catch { return; }
  if (await waitPaint(250)) return;
  try {
    const dbg = entry.contents.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    await dbg.sendCommand('DOM.enable').catch(() => {});
    await dbg.sendCommand('Overlay.enable').catch(() => {});
    await dbg.sendCommand('Overlay.highlightRect', { x: 0, y: 0, width: 1, height: 1, color: { r: 0, g: 0, b: 0, a: 0 } });
    await dbg.sendCommand('Overlay.hideHighlight').catch(() => {});
  } catch { /* 页面刚销毁 */ }
}

function layeredCdp(entry, method, params) {
  const dbg = entry.contents.debugger;
  try { if (!dbg.isAttached()) dbg.attach('1.3'); } catch (error) { log('[browser] debugger 附着失败：' + error.message); return; }
  dbg.sendCommand(method, params).catch(() => {});
}

// 画布上的输入 → 离屏页面（白名单、夹取与投递见 layered-input.cjs）
function layeredInput(sender, payload) {
  if (!layeredSinkKind(sender)) return;
  const entry = browserViews.get(String(payload?.targetId || ''));
  if (!entry || !entry.layered || entry.contents.isDestroyed()) return;
  entry.input.handle(payload?.ev || {});
}

// agent 的 browser(resize) 在壳模式下的落点（broker PUT target/<id>/viewport）：把这个
// target 的【逻辑视口】改成 CSS 像素 w×h。之前壳只在面板挂载那一刻才从前端拿到视口，
// 面板没开 / 手机远端在看 / agent 后台跑时 resize 等于没发生——页面 innerWidth 纹丝不动，
// 响应式断点根本触发不了（2026-09-10 修）。
//  - 挂在面板上 / 设备窗口里 → 按所在矩形重新 contain 缩放摆位；
//  - 停在 renderHost → 停靠尺寸 = 逻辑视口（scale 1，agent 截图 1:1）。
// body.dpr：>0 = agent 指定的 DPR；0 = 跟随显示器；不带 = 照旧。回包带 metrics:true，bridge 据此
// 知道几何与 DPR 由壳的设备指标覆盖负责、自己不必再叠「只覆盖 DSF」的校正（旧壳没有这个字段）。
function setTargetViewport(targetId, viewport) {
  const entry = browserViews.get(targetId);
  if (!entry) return { ok: false, error: 'target not found' };
  const width = Math.round(Number(viewport?.width) || 0);
  const height = Math.round(Number(viewport?.height) || 0);
  if (!(width > 0 && height > 0) || width > 8000 || height > 8000) return { ok: false, error: 'bad viewport' };
  if (viewport?.dpr != null) {
    const dpr = Number(viewport.dpr);
    entry.wantDpr = dpr > 0 ? Math.min(4, Math.max(0.5, dpr)) : 0;
  }
  entry.wantVp = { width, height };
  entry.logicalW = width; entry.logicalH = height;
  entry.metricsKey = '';   // bridge 量到偏差才会重发：一律补发覆盖，别被「同参数不重发」挡掉
  if (entry.layered) {
    // 同层：离屏页面直接改尺寸，画布按新纹理比例自己 contain，面板 / 设备窗口都不用重摆
    layoutLayered(entry);
    return { ok: true, viewport: entry.wantVp, mounted: entry.parent === 'main', metrics: true, dpr: viewDpr(entry), scale: 1 };
  }
  const mounted = entry.parent === 'main' && Boolean(entry.panelBox);
  if (mounted) mountBrowser(targetId, entry.panelBox, entry.wantVp).catch(() => {});
  else if (entry.parent === 'device') layoutDeviceBrowser();
  else parkToRenderHost(entry);
  return { ok: true, viewport: entry.wantVp, mounted, metrics: true, dpr: viewDpr(entry), scale: entry.scale ?? 1 };
}

// 标签的可见状态（broker GET target/<id>/view）：parent = main（主窗口面板）/ device（设备浏览器窗口）/ host（屏幕外停靠）。
function targetViewState(targetId) {
  const entry = browserViews.get(targetId);
  if (!entry) return { ok: false, error: 'target not found' };
  const holder = entry.parent === 'main' ? win : entry.parent === 'device' ? deviceBrowserWin : null;
  let windowShown = false;
  let focused = false;
  try {
    windowShown = Boolean(holder && !holder.isDestroyed() && holder.isVisible() && !holder.isMinimized());
    focused = windowShown && holder.isFocused();
  } catch { /* 窗口刚销毁 */ }
  return { ok: true, parent: entry.parent || '', mounted: entry.parent === 'main' && mountedTarget === targetId, windowShown, focused };
}

// S10 测试钩子：只在 SMOKE 模式下认——隔离的测试壳用约定的假 secret 与固定端口，E2E 脚本不必去读任何描述文件。
const testBrokerSecret = () => (SMOKE_MODE ? String(process.env.BRIDGE_DESKTOP_TEST_BROKER_SECRET || '') : '');
const testBrokerPort = () => (SMOKE_MODE ? Number(process.env.BRIDGE_DESKTOP_TEST_BROKER_PORT || 0) || 0 : 0);

async function startBrowserBroker() {
  if (brokerServer) return brokerUrl;
  const makeProxy = (tag, secret) => createCdpProxy({
    secret,
    port: () => brokerServer?.address()?.port || 0,
    listViews: () => [...browserViews].filter(([, entry]) => entry.tag === tag).map(([id, entry]) => {
      let title = '';
      let url = '';
      try { title = entry.contents.getTitle(); url = entry.contents.getURL(); } catch { /* 已销毁 */ }
      return { id, title, url };
    }),
    getView: (id) => {
      const entry = browserViews.get(String(id));
      // inputScale：几何归壳的设备指标覆盖管（见 applyViewMetrics），CDP 的鼠标/触摸坐标由 proxy 乘上画面比例
      // input：同层视图与画布共用一个输入路由，远端的点击也进得了独立进程的帧；非同层视图没有
      return entry && entry.tag === tag && !entry.contents.isDestroyed()
        ? { contents: entry.contents, inputScale: () => entry.scale ?? 1, input: entry.input }
        : null;
    },
    versionInfo: () => ({
      Browser: `Electron/${process.versions.electron}`,
      'Protocol-Version': '1.3',
      'User-Agent': session.fromPartition(AGENT_BROWSER_PARTITION).getUserAgent(),
      'V8-Version': process.versions.v8,
    }),
    // 跟踪 CDP 指令活动（离屏视图据此在有远程截图/直播时保持 60fps）；设备浏览器同时切换到活跃标签
    onActivity: (id, method) => {
      noteLayeredCdpActivity(id, method);
      if (tag === 'device') noteDeviceTarget(id);
    },
    log,
  });
  // S10：CDP 转发挂在 broker 上（/json/version、/json/list、/devtools/browser、/devtools/page/<id>），只认 agent 视图
  const serverSecret = testBrokerSecret() || randomBytes(24).toString('base64url');
  const deviceSecret = randomBytes(24).toString('base64url');
  cdpProxies.server = makeProxy('server', serverSecret);
  cdpProxies.device = makeProxy('device', deviceSecret);
  // 路径前缀的 secret 决定这条请求属于哪一路（常数时间比对；都不对就是 null）
  const route = (pathname) => {
    for (const tag of ['server', 'device']) {
      const leaf = cdpProxies[tag].leafOf(pathname);
      if (leaf !== null) return { tag, leaf, proxy: cdpProxies[tag] };
    }
    return null;
  };
  brokerServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://native');
    const hit = route(url.pathname);
    if (!hit) { res.writeHead(404); return res.end(); }
    const { tag, leaf, proxy } = hit;
    if (proxy.handleHttp(req, res, leaf)) return;
    if (req.method === 'POST' && leaf === 'target') {
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 16_384) { res.writeHead(413); return res.end(); }
      }
      let body;
      try { body = JSON.parse(raw || '{}'); } catch { res.writeHead(400); return res.end(); }
      try {
        const targetId = await createBrowserTarget(String(body.url || 'about:blank'), tag);
        const payload = JSON.stringify({ ok: true, targetId });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        return res.end(payload);
      } catch (error) {
        const payload = JSON.stringify({ error: error.message });
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(payload);
      }
    }
    const owned = (id) => browserViews.get(id)?.tag === tag;
    const closing = /^target\/([A-Fa-f0-9]+)$/.exec(leaf);
    if (req.method === 'DELETE' && closing) {
      const ok = owned(closing[1]) && closeBrowserTarget(closing[1]);
      res.writeHead(ok ? 204 : 404);
      return res.end();
    }
    // GET target/<id>/view：这个标签此刻用户看不看得到——挂在主窗口面板 / 设备浏览器窗口里、且那扇窗口
    // 显示着（没隐藏、没最小化）。bridge 的 agent 浏览器工具据此告诉 agent 要不要先请用户把浏览器打开。
    const viewReq = /^target\/([A-Fa-f0-9]+)\/view$/.exec(leaf);
    if (req.method === 'GET' && viewReq) {
      const result = owned(viewReq[1]) ? targetViewState(viewReq[1]) : { ok: false, error: 'target not found' };
      const payload = JSON.stringify(result);
      res.writeHead(result.ok ? 200 : 404, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      return res.end(payload);
    }
    // PUT target/<id>/viewport {width,height}：改逻辑视口（见 setTargetViewport）。
    // 找不到 target 回 404+JSON；旧壳对这条路径回裸 404——bridge 侧靠「有没有 body」区分。
    const vpReq = /^target\/([A-Fa-f0-9]+)\/viewport$/.exec(leaf);
    if ((req.method === 'PUT' || req.method === 'POST') && vpReq) {
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 4096) { res.writeHead(413); return res.end(); }
      }
      let body;
      try { body = JSON.parse(raw || '{}'); } catch { res.writeHead(400); return res.end(); }
      const result = owned(vpReq[1]) ? setTargetViewport(vpReq[1], body) : { ok: false, error: 'target not found' };
      const payload = JSON.stringify(result);
      res.writeHead(result.ok ? 200 : 404, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      return res.end(payload);
    }
    res.writeHead(404); res.end();
  });
  brokerServer.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try { pathname = new URL(req.url, 'http://broker').pathname; } catch {}
    const hit = route(pathname);
    if (!hit) { try { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); } catch {} return; }
    hit.proxy.handleUpgrade(req, socket, head);
  });
  await new Promise((resolve, reject) => {
    brokerServer.once('error', reject);
    brokerServer.listen(testBrokerPort(), '127.0.0.1', resolve);
  });
  brokerUrl = `http://127.0.0.1:${brokerServer.address().port}/${serverSecret}`;
  deviceBrokerUrl = `http://127.0.0.1:${brokerServer.address().port}/${deviceSecret}`;
  return brokerUrl;
}

// 「隐藏面板」= 把视图停回 renderHost（继续渲染），而不是 setVisible(false)。
function setViewRadius(entry, raw) {
  const radius = Math.max(0, Math.min(32, Math.round(Number(raw) || 0)));
  try { entry.view.setBorderRadius?.(radius); } catch { /* 已销毁 */ }
}

// 抓视图当前画面（被 DOM 层压住时前端用它定格）。挂在主窗或停在 renderHost 都能抓——两处都在持续合成。
async function captureBrowser(targetId) {
  const entry = browserViews.get(targetId);
  if (!entry) return { ok: false, error: 'target not found' };
  try {
    const img = await entry.contents.capturePage();
    if (img.isEmpty()) return { ok: false, error: 'empty' };
    return { ok: true, url: 'data:image/jpeg;base64,' + img.toJPEG(90).toString('base64') };
  } catch (error) { return { ok: false, error: error.message }; }
}

function hideBrowserViews(clearTarget = true) {
  // 「这台电脑上的浏览器」窗口里的设备视图不归主窗面板管，别把它们一起收走
  for (const [, entry] of browserViews) if (entry.parent !== 'device') parkToRenderHost(entry);
  if (clearTarget) mountedTarget = '';
}

// 面板几何：把【逻辑视口】按 contain 缩放居中摆进面板矩形，返回控件矩形与画面比例 scale
// （交给 applyViewMetrics 的设备指标覆盖）。页面按完整视口排版后整体缩小，面板小也不会把
// 画面裁掉、右侧留黑、逼出横向滚动条。zoom 恒 1：zoom 与覆盖相乘（实测 1280 覆盖 × zoom 0.5
// = 2560 的视口），两样绝不能同时用。
function fitBounds(box, viewport) {
  const vw = Math.round(Number(viewport?.width) || 0);
  const vh = Math.round(Number(viewport?.height) || 0);
  if (!(vw > 0 && vh > 0)) return { rect: box, scale: 1, logicalW: box.width, logicalH: box.height };
  const scale = Math.min(4, Math.max(0.02, Math.min(box.width / vw, box.height / vh)));
  const width = Math.max(1, Math.round(vw * scale));
  const height = Math.max(1, Math.round(vh * scale));
  return {
    rect: {
      x: box.x + Math.max(0, Math.round((box.width - width) / 2)),
      y: box.y + Math.max(0, Math.round((box.height - height) / 2)),
      width,
      height,
    },
    scale,
    logicalW: vw,
    logicalH: vh,
  };
}

async function mountBrowser(targetId, bounds, viewport) {
  if (!win || win.isDestroyed() || !targetId) { hideBrowserViews(); return { ok: false }; }
  // S10 顺手：只挂 broker 建的 agent 视图。以前找不到就按 DevTools id 在全 app 里找 webContents 并「收养」——主窗口、
  // Quick Ask 这些 app 自己的页面也能被当成 agent 视图挂上、再经 CDP 转发驱动。broker 现在是 agent 视图唯一的来源。
  const entry = browserViews.get(targetId);
  if (!entry) return { ok: false, error: 'target not found' };
  // 同层视图由 preload 画进 DOM（browser:sink），不走贴视图这条路
  if (entry.layered) return { ok: false, error: 'layered' };
  const b = sanitizeBounds(bounds);
  const fit = fitBounds(b, viewport);
  entry.wantVp = viewport && viewport.width > 0 && viewport.height > 0
    ? { width: Math.round(viewport.width), height: Math.round(viewport.height) }
    : null;
  entry.logicalW = fit.logicalW; entry.logicalH = fit.logicalH;
  entry.panelBox = b;   // 主窗藏起来又回来时按这块面板矩形原样挂回
  try {
    if (entry.parent === 'host' && renderHost && !renderHost.isDestroyed()) renderHost.contentView.removeChildView(entry.view);
    win.contentView.addChildView(entry.view);
    entry.view.setVisible(true);
    entry.view.setBounds(fit.rect);
    // 四角按面板圆角裁（前端从面板 computed style 量来；没给就是直角）——视图看起来是卡片里的画面，
    // 而不是一块方方正正贴在 app 上的窗口
    setViewRadius(entry, bounds?.radius);
    entry.parent = 'main';
    applyViewMetrics(entry, fit.scale);
  } catch (error) { return { ok: false, error: error.message }; }
  // 其余视图停回 renderHost（仍渲染，供其他面板/远端）。
  for (const [id, other] of browserViews) { if (id !== targetId && other.parent !== 'device') parkToRenderHost(other); }
  mountedTarget = targetId;
  return { ok: true };
}

// ── 这台电脑上的浏览器（设备浏览器）────────────────────────────────────────
// 服务端上的 agent 经设备工具 mcp__device__browser 驱动的浏览器：与 agent 浏览器同一独立分区（不碰主窗的登录态），
// 画面放在一扇自己的窗口里——agent 一用它，窗口就（不抢焦点地）出现，用户全程看得见、随时能接手或关掉。
let deviceBrowserWin = null;
let deviceShownTarget = '';
let deviceLastTarget = '';
let deviceBrowserModule = null;

function updateDeviceBrowserTitle() {
  if (!deviceBrowserWin || deviceBrowserWin.isDestroyed()) return;
  const entry = deviceShownTarget ? browserViews.get(deviceShownTarget) : null;
  let page = '';
  try { page = entry ? (entry.contents.getTitle() || entry.contents.getURL()) : ''; } catch {}
  deviceBrowserWin.setTitle(page ? t('此电脑上的浏览器 · {page}', { page: clipText(page, 60) }) : t('此电脑上的浏览器'));
}

function layoutDeviceBrowser() {
  if (!deviceBrowserWin || deviceBrowserWin.isDestroyed()) return;
  const entry = deviceShownTarget ? browserViews.get(deviceShownTarget) : null;
  if (!entry || entry.parent !== 'device' || entry.layered) return;   // 同层：设备窗口里的画布自己 contain
  const [w, h] = deviceBrowserWin.getContentSize();
  const fit = fitBounds({ x: 0, y: 0, width: Math.max(1, w), height: Math.max(1, h) }, { width: entry.logicalW || 1280, height: entry.logicalH || 900 });
  entry.view.setBounds(fit.rect);
  applyViewMetrics(entry, fit.scale);
}

function ensureDeviceBrowserWindow() {
  if (deviceBrowserWin && !deviceBrowserWin.isDestroyed()) return deviceBrowserWin;
  const icon = appIconPath();
  deviceBrowserWin = new BrowserWindow({
    width: 1120, height: 800, minWidth: 480, minHeight: 360, show: false,
    title: t('此电脑上的浏览器'), backgroundColor: '#ffffff', autoHideMenuBar: true,
    ...(fs.existsSync(icon) ? { icon } : {}),
    // 同层：窗口里是一页本地画布（device-browser.html），画面与输入走和主窗面板同一套 preload
    ...(LAYERED_BROWSER ? { webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false } } : {}),
  });
  deviceBrowserWin.removeMenu();
  deviceBrowserWin.on('resize', layoutDeviceBrowser);
  // 关窗只是收起：视图停回屏幕外继续渲染，agent 的截图与操作不断；下次用到再出来。
  deviceBrowserWin.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    for (const [, entry] of browserViews) if (entry.parent === 'device') parkToRenderHost(entry);
    deviceShownTarget = '';
    deviceBrowserWin.hide();
    // 同层：卸掉画布页（窗口藏起来后页面不再要帧），下次 showDeviceBrowser 按新标签重载
    if (LAYERED_BROWSER) deviceBrowserWin.webContents.loadURL('about:blank').catch(() => {});
  });
  deviceBrowserWin.on('closed', () => { deviceBrowserWin = null; deviceShownTarget = ''; });
  return deviceBrowserWin;
}

function showDeviceBrowser(targetId) {
  const entry = browserViews.get(targetId);
  if (!entry || entry.tag !== 'device') return;
  const dwin = ensureDeviceBrowserWindow();
  if (entry.layered) {
    if (deviceShownTarget !== targetId) {
      deviceShownTarget = targetId;
      dwin.loadFile(path.join(__dirname, 'device-browser.html'), { query: { target: targetId } })
        .catch((error) => log('[device-browser] 画布页加载失败：' + error.message));
    }
    updateDeviceBrowserTitle();
    if (!dwin.isVisible() && !SMOKE_MODE) dwin.showInactive();
    return;
  }
  if (deviceShownTarget !== targetId) {
    const prev = deviceShownTarget ? browserViews.get(deviceShownTarget) : null;
    if (prev && prev.parent === 'device') parkToRenderHost(prev);
    try {
      if (entry.parent === 'host' && renderHost && !renderHost.isDestroyed()) renderHost.contentView.removeChildView(entry.view);
      else if (entry.parent === 'main' && win && !win.isDestroyed()) win.contentView.removeChildView(entry.view);
      dwin.contentView.addChildView(entry.view);
      entry.view.setVisible(true);
      setViewRadius(entry, 0);   // 独立窗口里铺满，不要主窗面板的圆角
      entry.parent = 'device';
      deviceShownTarget = targetId;
    } catch (error) { log('[device-browser] 挂视图失败：' + error.message); return; }
  }
  layoutDeviceBrowser();
  updateDeviceBrowserTitle();
  if (!dwin.isVisible() && !SMOKE_MODE) dwin.showInactive();
}

function noteDeviceTarget(targetId) {
  if (!targetId || browserViews.get(targetId)?.tag !== 'device') return;
  deviceLastTarget = targetId;
}

function showLatestDeviceTarget() {
  const ids = [...browserViews].filter(([, e]) => e.tag === 'device').map(([id]) => id);
  const id = ids.includes(deviceLastTarget) ? deviceLastTarget : ids[ids.length - 1];
  if (id) showDeviceBrowser(id);
  else if (deviceBrowserWin && !deviceBrowserWin.isDestroyed()) deviceBrowserWin.hide();
}

// 本进程里的浏览器栈（bridge 源码 src/runtime 下的 ESM）。两个环境变量只给它读（desktop-host.mjs / paths.mjs，
// paths 在导入时就读数据根）——起本机服务端子进程时会剔掉。
function importDeviceRuntime(file) {
  const { pathToFileURL } = require('node:url');
  if (deviceBrokerUrl) process.env.BRIDGE_DESKTOP_BROKER = deviceBrokerUrl;
  process.env.BRIDGE_DATA_ROOT = path.join(CLIENT_HOME, 'data', 'device');
  fs.mkdirSync(process.env.BRIDGE_DATA_ROOT, { recursive: true });
  return import(pathToFileURL(path.join(deviceRuntimeRoot(), 'src', 'runtime', file)).href);
}

// ── Web Bridge：agent 操作用户自己的 Edge / Chrome（装了 Web Bridge 扩展，扩展文件在安装目录 web-bridge\）────
// 扩展连本机回环端口（47821 起，src/runtime/web-bridge.mjs）；服务端各 agent 的设备浏览器工具带 browser 参数选浏览器，
// 经设备通道 op=browser 落到 runDeviceBrowser。客户端一启动就开着端口，扩展随时能连上（agent 列浏览器时现查）。
let webBridgeHub = null;
let webBridgeStarting = null;
const WEB_BRIDGE_DIR = path.join(INSTALL_ROOT, 'web-bridge');

function startWebBridge() {
  if (webBridgeHub) return Promise.resolve(webBridgeHub);
  if (webBridgeStarting) return webBridgeStarting;
  if (!fs.existsSync(path.join(deviceRuntimeRoot(), 'src', 'runtime', 'web-bridge.mjs'))) return Promise.resolve(null);
  webBridgeStarting = (async () => {
    const mod = await importDeviceRuntime('web-bridge.mjs');
    const hub = new mod.WebBridgeHub({
      log,
      extensionDir: fs.existsSync(path.join(WEB_BRIDGE_DIR, 'manifest.json')) ? WEB_BRIDGE_DIR : '',
      clientName: os.hostname(),
      onChange: () => scheduleLocalPcState(),
      onStop: ({ link, owners }) => {
        // 用户在浏览器里叫停：扩展那边已经有反馈，这里只记日志（不再弹屏幕状态条）
        log(`[web-bridge] 用户叫停：${link.label} ${owners.join(', ')}`);
      },
    });
    await hub.listen();
    webBridgeHub = hub;
    return hub;
  })().catch((error) => {
    log('[web-bridge] 启动失败：' + (error?.message || error));
    webBridgeStarting = null;
    return null;
  });
  return webBridgeStarting;
}

// 设备 op browsers：这台电脑上连着的浏览器（服务端 devices / status 列表用）。
// 服务端对账（src/runtime/web-bridge-reconcile.mjs）另带两种参数：
//   { owners: true }      每个浏览器多报一栏 owners——还留着标签组 / 接手着标签的会话；
//   { release: [会话键] }  这些会话已经删了 / 归档了：让扩展收掉它们的标签组、交还它们接手的标签。
async function listDeviceBrowsers(args = {}) {
  const hub = await startWebBridge();
  if (Array.isArray(args.release) && args.release.length) {
    return { released: hub && typeof hub.releaseOwners === 'function' ? hub.releaseOwners(args.release) : 0 };
  }
  const browsers = hub ? hub.browsers() : [];
  if (args.owners && hub && typeof hub.owners === 'function') {
    const rows = await hub.owners();
    for (const b of browsers) b.owners = rows.find((r) => r.id === b.id)?.owners || [];
  }
  return {
    browsers,
    listening: Boolean(hub),
    port: hub?.port || 0,
    extensionDir: fs.existsSync(path.join(WEB_BRIDGE_DIR, 'manifest.json')) ? WEB_BRIDGE_DIR : '',
  };
}

const WEB_BRIDGE_INSTALL_HINT = () => {
  const dir = fs.existsSync(path.join(WEB_BRIDGE_DIR, 'manifest.json')) ? WEB_BRIDGE_DIR : '';
  return dir
    ? `\n要让 agent 用某个浏览器：最省事是请用户点托盘里的「将 Web Bridge 安装到浏览器…」（会选中扩展文件夹、复制扩展页地址并打开浏览器）。手动装：在那个 Edge / Chrome 里打开 edge://extensions（或 chrome://extensions）→ 开「开发人员模式」→ 把文件夹 ${dir} 拖进去，或「加载解压缩的扩展」选它。扩展图标显示「已连接 bridge」即可；可以在扩展弹窗里给浏览器起名字。`
    : '\n这个客户端的安装目录里没有 Web Bridge 扩展文件：请用户更新桌面客户端。';
};

// 托盘「把 Web Bridge 装到浏览器」：扩展不在商店，只能「加载解压缩的扩展」，难的是找到文件夹。
// 浏览器不让命令行打开 edge:// / chrome:// 内部页（实测都落成新标签页），能代劳的就这三样：
// 资源管理器里选中扩展文件夹（可直接拖进扩展页）、扩展页地址进剪贴板、把浏览器拉起来。
function webBridgeBrowsers() {
  return webBridgeBrowserList.installedBrowsers();
}

function webBridgeTrayItem() {
  const linked = webBridgeHub ? webBridgeHub.browsers() : [];
  return {
    id: 'web-bridge', icon: 'browser', label: t('将 Web Bridge 安装到浏览器…'),
    sub: linked.length
      ? t('已连接：{names}', { names: linked.map((b) => b.label).join('、') })
      : '',
  };
}

async function guideWebBridgeInstall() {
  if (!fs.existsSync(path.join(WEB_BRIDGE_DIR, 'manifest.json'))) {
    await dialog.showMessageBox({
      type: 'warning', title: 'Web Bridge', noLink: true, buttons: [t('知道了')],
      message: t('安装目录中未找到 Web Bridge 扩展文件'),
      detail: t('请将客户端更新到最新版本。'),
    }).catch(() => {});
    return;
  }
  const browsers = webBridgeBrowsers();
  const buttons = [...browsers.map((b) => t('安装到 {name}', { name: b.name })), t('仅打开文件夹'), t('取消')];
  const r = await dialog.showMessageBox({
    type: 'info', title: 'Web Bridge', noLink: true, buttons, defaultId: 0, cancelId: buttons.length - 1,
    message: t('将 Web Bridge 扩展安装到浏览器'),
    detail: [
      ...webBridgeBrowserList.guideSteps(),
      t('2. 开启「开发人员模式」（Edge 位于左侧栏底部，Chrome 位于右上角）'),
      t('3. 将选中的 web-bridge 文件夹拖到扩展页，或点击「加载解压缩的扩展」并选择该文件夹'),
      '',
      t('扩展图标显示「已连接 bridge」即表示安装完成。客户端更新时，扩展将自动更新。'),
      t('扩展文件夹：{dir}', { dir: WEB_BRIDGE_DIR }),
    ].join('\n'),
  }).catch(() => ({ response: buttons.length - 1 }));
  if (r.response >= buttons.length - 1) return;
  const browser = browsers[r.response];
  shell.showItemInFolder(WEB_BRIDGE_DIR);
  if (!browser) { clipboard.writeText(WEB_BRIDGE_DIR); return; }
  clipboard.writeText(browser.page);
  try { spawn(browser.exe, browser.args || [], { detached: true, stdio: 'ignore' }).unref(); }
  catch (error) { log('[web-bridge] 拉起浏览器失败：' + (error?.message || error)); }
  try {
    if (Notification.isSupported()) new Notification({
      title: t('已复制 {page}', { page: browser.page }),
      body: t('在 {name} 地址栏中粘贴并打开，开启「开发人员模式」（{where}），然后将选中的 web-bridge 文件夹拖入扩展页。', { name: browser.name, where: browser.devMode }),
    }).show();
  } catch {}
}

// 设备浏览器的动作：用 bridge 源码里同一套浏览器动作（browser-actions.mjs，零第三方依赖）。
//   browser 不给 / builtin → 本壳 device 那一路 broker 的内置浏览器（独立分区）；每个 agent 会话一个实例，互不抢页面；
//   其余 → Web Bridge 选出的用户浏览器（WebBridgeHub.resolve 挑不出唯一一个就报错并列出候选）。
async function runDeviceBrowser(args, who = {}) {
  const { browser: sel, ...rest } = args || {};
  const action = String(rest.action || '');
  if (action === 'browsers') {
    const hub = await startWebBridge();
    return { mcp: { content: [{ type: 'text', text: (hub ? hub.describe() : '这个客户端的 Web Bridge 没有启动（端口被占用或版本过旧），只能用内置浏览器。') + WEB_BRIDGE_INSTALL_HINT() }] } };
  }
  const builtinWord = /^\s*(builtin|built-in|internal|bridge|内置|内置浏览器)?\s*$/i.test(String(sel ?? ''));
  const hub = builtinWord ? webBridgeHub : await startWebBridge();
  if (!builtinWord && !hub) throw new Error(t('此客户端的 Web Bridge 未启动（端口被占用或版本过旧），无法使用你的浏览器；不传 browser 参数时将使用内置浏览器'));
  let target = 'builtin';
  if (!builtinWord) {
    try { target = hub.resolve(sel); } catch (error) { throw new Error(String(error?.message || error) + WEB_BRIDGE_INSTALL_HINT()); }
  }
  // 浏览器动作不点屏幕上的状态条 / 光圈：只有浏览器有反应（Web Bridge 扩展自己画标签组颜色、页面描边和停止键）
  if (target !== 'builtin') return { mcp: await hub.run(target, rest, who) };
  if (!deviceBrokerUrl) throw new Error(t('内置浏览器尚未就绪'));
  if (!deviceBrowserModule) {
    deviceBrowserModule = importDeviceRuntime('browser-actions.mjs');
    deviceBrowserModule.catch(() => { deviceBrowserModule = null; });
  }
  const { runBrowserAction } = await deviceBrowserModule;
  // 每个 agent 会话一个页面（池键只是个名字）：两个会话同时用内置浏览器不再抢同一个标签
  const owner = `${String(who.by || 'agent').replace(/[^\w.-]/g, '')}-${String(who.session || '').replace(/[^\w.-]/g, '').slice(0, 64) || 'default'}`;
  const ws = path.join(CLIENT_HOME, 'data', 'device', 'sessions', owner);
  const r = await runBrowserAction(ws, rest);
  showLatestDeviceTarget();
  return { mcp: r };
}

// 客户端更新与功能扩展离线包从当前服务端拉（/d/<设备令牌>/client/*，老中继同一套路径），清单里的镜像优先。
function capabilityBase() {
  const link = deviceLink();
  return link ? `${link.origin}/d/${link.token}` : '';
}

function compareVersions(a, b) {
  const aa = String(a || '').split(/[.-]/).map((x) => Number(x) || 0);
  const bb = String(b || '').split(/[.-]/).map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
    if ((aa[i] || 0) !== (bb[i] || 0)) return (aa[i] || 0) - (bb[i] || 0);
  }
  return 0;
}

// 启动时对账上个进程留下的更新状态（规则在 update-gate.cjs 的 leftoverState）：下到一半、等空闲、交接中都随那个进程作废。
// state 停在 installing，说明我们 spawn 完安装器就退出了，
// 谁也没确认它到底装没装上。拿真实 version.json 比一比——不一致就是被静默中止了
// （一个被占用的文件足矣），必须说出来，否则用户只会看到「又提示有新版」而不知道为什么。
const RECEIPT_POLL_MS = 3000;
function reconcileInstall() {
  if (updateState?.state === 'none') return;
  const current = currentVersion().version;
  // 小助手装完写的回执（S1-5）：安装器的退出码，装没装上之外再说清为什么
  let receipt = null;
  if (updateState?.receipt) { try { receipt = updateGate.readReceipt(fs.readFileSync(updateState.receipt, 'utf8')); } catch {} }
  const left = updateGate.leftoverState(updateState, { fileExists: (file) => fs.existsSync(file), current, compare: compareVersions, receipt });
  if (left?.action === 'wait') {
    // 安装器还在跑时壳又被打开了：现在就判「没装成」会接着去下载，随后被安装器收尾时结束在半路。等它的回执
    if (!updateSettling) log(`[update] ${updateState.attempted} 的安装程序还没有回执，等它结束再对账`);
    updateSettling = true;
    setTimeout(reconcileInstall, RECEIPT_POLL_MS);
    return;
  }
  updateSettling = false;
  if (!left) return;
  if (left.action === 'reset') {
    if (updateState?.state === 'downloading') log(`[update] 上次下载未完成（${updateState.version || '?'}），已重置，可继续下载`);
    setUpdate(left.state === 'ready' ? { ...handoffFree(updateState), state: 'ready' } : { state: 'none' });
    return;
  }
  if (left.action === 'installed') {
    log(`[update] ${updateState.attempted} 安装成功${receipt ? `（安装器退出码 ${receipt.exit}）` : ''}`);
    const hosting = Boolean(updateState.hosting);
    setUpdate({ state: 'none', current });
    // 装完回来报一声：小助手拉起的是 --hidden，人多半不在窗口前。通知要等 ensureToastIdentity 钉好发送者身份之后再发
    setTimeout(() => notifyUpdated(current, hosting), 4000);
    return;
  }
  log(`[update] 安装未生效：期望 ${updateState.attempted}，实际仍是 ${current}${receipt ? `（安装器退出码 ${receipt.exit}）` : ''}`);
  const exitWhy = receipt ? updateGate.installerExitText(receipt.exit) : '';
  setUpdate({
    ...updateState,
    state: 'failed',
    current,
    error: t('安装已中止，当前仍为 {current}。可能是安装目录中的文件被其他进程占用，详见 {log}。也可双击已下载的安装包手动重新安装，安装程序将显示被占用的文件。', {
      current, log: updateState.logFile || path.join(CLIENT_HOME, 'updates', 'install.log'),
    }) + (exitWhy ? '\n' + exitWhy : ''),
  });
}

function notifyUpdated(version, hosting) {
  try {
    if (!Notification.isSupported()) return;
    const n = updateGate.afterUpdateNotice({ version, hosting, name: shellTitle() });
    const note = new Notification({ title: n.title, body: n.body });
    note.on('click', () => showMainWindow());
    note.show();
  } catch (error) { log('[update] 更新完成通知失败：' + error.message); }
}

// macOS 有新版时的系统通知（同一版只发一次，见 mac-app.cjs 的 manualUpdate）；点它 = 讲清楚怎么手动替换（mac-update.cjs）
function notifyManualUpdate({ title, body }) {
  if (!Notification.isSupported()) return;
  const note = new Notification({ title, body });
  note.on('click', () => { macUpdate.open().catch((error) => log('[update] 打开新版提示失败：' + redactUrl(error.message))); });
  note.show();
}
// macOS 的新版检查与一键替换流程（GitHub 优先、服务端插件兜底；启动后与每隔几小时查一次）。非 macOS 是空操作。
const macUpdate = macUpdateFlow.createFlow({
  app, dialog, shell,
  state: () => updateState,
  setState: setUpdate,
  record: (check, { quiet = false } = {}) => macApp.manualUpdate({ check, set: setUpdate, current: () => updateState, notify: quiet ? null : notifyManualUpdate }),
  version: () => currentVersion().version,
  base: capabilityBase,
  fetchImpl: (url, init) => electronNet.fetch(url, init),
  onUpdated: ({ title, body }) => {
    if (!Notification.isSupported()) return;
    const note = new Notification({ title, body });
    note.on('click', () => showMainWindow());
    note.show();
  },
  onQuit: () => requestQuit(),
  onChange: () => refreshTray(),
  log,
});
const checkManualUpdate = () => macUpdate.poll().then((state) => { refreshTray(); return state; });
// macOS：向服务端上报本机的 SMB 挂载与共享、执行路径对照的实测，并按服务端下发的清单开机自动挂载 SMB 共享（platform/mac-mapping-agent.cjs）。档位「关闭」时不发请求；非 macOS 是空操作
// 应挂的 NAS 盘一直挂不上时的系统通知（去抖由自动挂载自己做）
const notifyMacMount = ({ title, body }) => { if (Notification.isSupported()) new Notification({ title, body }).show(); };
const macMapping = macMappingAgent.createAgent({ base: capabilityBase, mode: configuredLocalPcMode, version: () => currentVersion().version, log, powerMonitor, stateDir: app.getPath('userData'), notify: notifyMacMount });

async function checkUpdate() {
  const base = capabilityBase();
  if (!base) throw new Error(t('客户端尚未配对'));
  const current = currentVersion();
  // 顺带报上本机装的版本：主机控制台据此显示每台客户端是否落后（没开远程操作的也看得到）。
  const response = await fetch(base + '/client/version?current=' + encodeURIComponent(current.version || ''), { cache: 'no-store', signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error(t('更新服务返回 {status}', { status: response.status }));
  const latest = await response.json();
  const available = compareVersions(latest.version, current.version) > 0;
  // 正在下 / 正等服务端空闲去装 / 正交接安装时别把状态冲成 none（S1-5）：清单一时回退或回的是当前版本，等服务端为装更新
  // 让位退出后就接不上安装器了
  if (!available && !updateBusyNow()) {
    setUpdate({ state: 'none', current: current.version, latest: latest.version });
  }
  return { available, current, latest };
}

// 更新下载器（并发分块 + 断点续传）在 update-download.cjs，纯逻辑可单测。
// 起因：安装包 200MB，回源要经服务端所在电脑的 cloudflared 隧道，单流恒被高 RTT 卡死。
const UPDATE_WORKERS = Math.max(1, Math.min(16, Number(process.env.BRIDGE_UPDATE_WORKERS) || 6));
const UPDATE_CHUNK_BYTES = Math.max(1 << 20, Number(process.env.BRIDGE_UPDATE_CHUNK) || (8 * 1024 * 1024));

// 从查版本到扩展排好，整段算一次下载。downloadInstaller 之外的步骤（改名、建目录…）抛错时状态还停在「下载中」，在这里统一落到 error。
const downloadFlight = lazyObject(() => updateGate.singleFlight(runDownloadUpdate, (error) => {
  if (updateState.state === 'downloading') setUpdate({ state: 'error', error: error.message, version: updateState.version });
}));

async function downloadUpdate() {
  // macOS：只查版本、说清楚请手动替换，不下任何安装包
  if (!macShell.selfUpdates()) return checkManualUpdate();
  // 正在下，或已下好、正等服务端空闲去装（S1-5）：别再查一遍把状态冲回 ready。界面靠广播看进度，不用等它下完
  if (updateBusyNow()) return updateState;
  return downloadFlight.start();
}

async function runDownloadUpdate() {
  // 查版本、给本地主包算校验都可能要几秒，这段也算「下载中」：设置页点完半秒就按状态判成败，读到上一次的 none / error 会当成下载失败。
  // 手上有能装的包时例外：它随时可装，不为重查把它藏起来
  const before = updateState;
  const marked = !installReady();
  if (marked) setUpdate({ state: 'downloading', pct: 0, received: 0, total: 0, speed: 0 });
  let checked;
  try { checked = await checkUpdate(); }
  catch (error) {
    // 版本都没查成，等于没开始下：放回原来的状态，上次安装失败的说明别被一次断网冲掉
    if (marked) setUpdate(before);
    throw error;
  }
  if (!checked.available) return setUpdate({ state: 'none', current: checked.current.version, latest: checked.latest.version });
  const base = capabilityBase();
  const latest = checked.latest;
  const dir = path.join(CLIENT_HOME, 'updates');
  await fsp.mkdir(dir, { recursive: true });
  const partial = path.join(dir, `bridge-client-setup-${latest.version}.exe.partial`);
  const plan = `${partial}.json`;
  const final = partial.slice(0, -'.partial'.length);
  // 上一次已经下好主包、只是功能扩展没下完：主包校验得过就不再重下。
  if (latest.sha256 && fs.existsSync(final)) {
    const have = await updateDownload.fileSha256(final).catch(() => '');
    if (have && have.toLowerCase() === String(latest.sha256).toLowerCase()) {
      log(`[update] ${latest.version} 主包已在本地且校验通过，跳过下载`);
      await downloadModuleUpdates(latest, base);
      return setUpdate({ state: 'ready', version: latest.version, pct: 100, file: final, sha256: have, notes: latest.notes || '' });
    }
  }
  // 源的顺序：清单里的镜像（客户端能直连的地方）优先，中继永远排最后兜底。
  // 镜像不需要被信任——清单和 sha256 来自带令牌的中继，下完校验不过就换下一个源。
  const mirrors = (Array.isArray(latest.mirrors) ? latest.mirrors : [])
    .map((m) => (typeof m === 'string' ? m : m && m.url))
    .filter((u) => typeof u === 'string' && /^https:\/\//i.test(u));
  // downloadPath 为空串＝服务端本机没有这个包、只能走镜像（client-release.mjs 上游 / 只有镜像的清单），
  // 这时再兜底中继只会多一次 404，还把镜像的真实报错盖掉。没有这个字段的是老服务端，照旧用老路径。
  const relayPath = latest.downloadPath === '' && mirrors.length ? '' : (latest.downloadPath || '/client/download');
  const urls = [...mirrors, ...(relayPath ? [base + relayPath] : [])];

  const total = Number(latest.size || 0);
  const startedAt = Date.now();
  let lastProgressAt = 0;
  let parallel = UPDATE_WORKERS;
  let knownTotal = total;
  const onProgress = (received) => {
    const now = Date.now();
    if (now - lastProgressAt < 120) return;
    lastProgressAt = now;
    const secs = (now - startedAt) / 1000;
    setUpdate({
      state: 'downloading', version: latest.version, received, total: knownTotal,
      pct: knownTotal ? Math.round(received / knownTotal * 1000) / 10 : 0,
      speed: secs > 0.5 ? Math.round(received / secs) : 0,
      parallel,
    });
  };
  setUpdate({ state: 'downloading', version: latest.version, pct: 0, received: 0, total, speed: 0, parallel });

  let result;
  try {
    result = await updateDownload.downloadInstaller({
      urls, partial, total, latest, onProgress, log,
      workers: UPDATE_WORKERS, chunkBytes: UPDATE_CHUNK_BYTES, proxyFor: updateProxyFor,
    });
    knownTotal = result.total || knownTotal;
    parallel = result.ranged ? UPDATE_WORKERS : 1;
  } catch (error) {
    // 分块模式会保留 .partial + 计划文件（下次点更新接着下）；单流和校验失败没得续，
    // downloadInstaller 已就地清掉。
    setUpdate({ state: 'error', error: error.message, version: latest.version });
    throw error;
  }
  // 校验在 downloadInstaller 里做（校验不过会换源重来），走到这里 digest 一定是对的。
  const digest = result.digest;
  await fsp.rm(final, { force: true }).catch(() => {});
  await fsp.rename(partial, final);
  await fsp.rm(plan, { force: true }).catch(() => {});
  const secs = Math.max(0.001, (Date.now() - startedAt) / 1000);
  const fresh = Math.max(0, knownTotal - (result.resumedBytes || 0));
  log(`[update] ${latest.version} 下载完成：${(knownTotal / 1048576).toFixed(1)}MB`
    + `${result.resumedBytes ? `（其中续传 ${(result.resumedBytes / 1048576).toFixed(1)}MB）` : ''}`
    + ` / ${secs.toFixed(1)}s = ${(fresh / 1024 / secs).toFixed(0)} KB/s`
    + `（${result.ranged ? UPDATE_WORKERS + ' 路分块' : '单流'}，源 ${updateDownload.maskUrl(result.source)}）`);
  // 已装的功能扩展换成同一次打包的新版（失败就整次更新报错——主包留着，重试只补下扩展）。
  await downloadModuleUpdates(latest, base);
  return setUpdate({ state: 'ready', version: latest.version, pct: 100, file: final, sha256: digest, notes: latest.notes || '' });
}

// —— 功能扩展跟着主程序一起更新 ——
// 扩展（Vertex / Codex / dimensio）装在数据目录 data\modules\<id>，覆盖安装主程序碰不到它们；
// 可离线包必须和主程序同一次打包（bridge 按 buildId 拒载不匹配的）。所以主包下好后，把已装扩展的新版
// 也下好、校验、解开放进 modules\.pending\<id>：新主程序第一次启动时 bridge 换上（打包号对上才换，
// 主程序没装上就先不换——见 src/modules/registry.mjs 的 applyPending）。
const MODULES_DIR = path.join(CLIENT_HOME, 'data', 'modules');
const BSDTAR = 'C:\\Windows\\System32\\tar.exe';

function installedModuleIds() {
  const ids = new Set();
  for (const root of [MODULES_DIR, path.join(MODULES_DIR, '.pending')]) {
    try {
      for (const e of fs.readdirSync(root, { withFileTypes: true })) {
        if (e.isDirectory() && /^[a-z]+$/.test(e.name) && fs.existsSync(path.join(root, e.name, 'bridge-module.json'))) ids.add(e.name);
      }
    } catch {}
  }
  // 模块化之前的旧版主程序把 dimensio（harness）内置在程序目录里：升级后它成了功能扩展，替用户接上，
  // 不然更新完 dimensio 分页凭空消失。（这一版的安装器会把旧的 app\harness 清掉。）
  if (fs.existsSync(path.join(INSTALL_ROOT, 'app', 'harness', 'server', 'index.ts'))) ids.add('dimensio');
  return [...ids];
}

async function downloadModuleUpdates(latest, base) {
  const mods = latest && latest.modules && typeof latest.modules === 'object' ? latest.modules : {};
  const ids = installedModuleIds().filter((id) => mods[id] && mods[id].file);
  if (!ids.length) return [];
  const dir = path.join(CLIENT_HOME, 'updates');
  for (const id of ids) {
    const m = mods[id];
    const partial = path.join(dir, path.basename(String(m.file)) + '.partial');
    const zip = partial.slice(0, -'.partial'.length);
    const total = Number(m.size || 0);
    const startedAt = Date.now();
    let last = 0;
    setUpdate({ state: 'downloading', version: latest.version, module: id, pct: 0, received: 0, total, speed: 0 });
    try {
      await updateDownload.downloadInstaller({
        // 镜像（GitHub Release / 对象存储）优先、中继兜底——同安装包；镜像不需要可信，下完按 sha256 校验
        urls: [...(Array.isArray(m.mirrors) ? m.mirrors : []).filter((u) => typeof u === 'string' && /^https:\/\//i.test(u)),
          base + '/client/module?id=' + encodeURIComponent(id)],
        partial, total,
        latest: { version: latest.version, size: total, sha256: m.sha256 },
        onProgress: (received) => {
          const now = Date.now();
          if (now - last < 120) return;
          last = now;
          const secs = (now - startedAt) / 1000;
          setUpdate({ state: 'downloading', version: latest.version, module: id, received, total,
            pct: total ? Math.round(received / total * 1000) / 10 : 0, speed: secs > 0.5 ? Math.round(received / secs) : 0 });
        },
        log, workers: UPDATE_WORKERS, chunkBytes: UPDATE_CHUNK_BYTES, proxyFor: updateProxyFor,
      });
      await fsp.rm(zip, { force: true }).catch(() => {});
      await fsp.rename(partial, zip);
      await fsp.rm(partial + '.json', { force: true }).catch(() => {});
      stageModulePackage(id, zip, latest.buildId);
      await fsp.rm(zip, { force: true }).catch(() => {});
      log(`[update] 功能扩展 ${id} 新版已排进待生效（${(total / 1048576).toFixed(1)}MB）`);
    } catch (error) {
      const msg = t('功能扩展「{id}」的新版本下载失败：{reason}。主程序安装包已保留，重试时仅重新下载该扩展。', { id, reason: error.message });
      setUpdate({ state: 'error', error: msg, version: latest.version });
      throw new Error(msg);
    }
  }
  return ids;
}

// 解开离线包 → 核对清单（id、打包号）→ 原子换进 .pending\<id>（覆盖之前排着的、撤掉待卸载标记）。
function stageModulePackage(id, zip, buildId) {
  const pending = path.join(MODULES_DIR, '.pending');
  const tmp = path.join(MODULES_DIR, '.staging', `upd-${id}-${Date.now()}`);
  fs.mkdirSync(tmp, { recursive: true });
  try {
    try { execFileSync(BSDTAR, ['-xf', zip, '-C', tmp], { windowsHide: true, stdio: 'ignore' }); }
    catch { execFileSync(BSDTAR, ['--options', 'hdrcharset=UTF-8', '-xf', zip, '-C', tmp], { windowsHide: true, stdio: 'ignore' }); }
    const manifest = JSON.parse(fs.readFileSync(path.join(tmp, 'bridge-module.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (manifest.id !== id) throw new Error(t('离线包与 {id} 不匹配', { id }));
    if (buildId && manifest.buildId !== buildId) throw new Error(t('离线包的构建号不匹配'));
    fs.mkdirSync(pending, { recursive: true });
    fs.rmSync(path.join(pending, id), { recursive: true, force: true });
    fs.rmSync(path.join(pending, id + '.remove'), { force: true });
    fs.renameSync(tmp, path.join(pending, id));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ── 装更新（S1-5：更新不把自己踢下线；纯逻辑与文案在 update-gate.cjs）──
// 这台电脑托管着本机服务端（managed，自己拉起的或沿用来的实例）时，装更新 = 服务端要停一两分钟：
//   · 先问服务端此刻有几轮在跑（所有人的）。没有就直接走；有就问「空闲后自动更新 / 立即更新（会中断）/ 取消」（远程下发的直接按空闲）；
//   · 「空闲后自动更新」= 以 reason:'update' 请求服务端的空闲时重启：服务端等轮都跑完、排空 dimensio、推 server.restart 给所有设备，
//     再以 75 退出；本壳在子进程 exit 里接住（pendingInstall）去跑安装器，不再按守护重拉。沿用来的实例收不到 exit，靠轮询发现它退了；
//   · 「立即更新」= 同一条路的 mode:'now'（照样排空 dimensio、推 going），服务端没应答时才退回硬停；
//   · 状态：waiting-idle 等对话跑完（设置页显示「等 N 个对话跑完后自动安装」，可取消、可立即装）→ handing-off 服务端在退、马上起安装器
//     （撤不回了，设置页只转圈）→ installing。服务端那边取消或等满 30 分钟放弃，回到 ready 并写明原因（note）；
//   · 任何一步装不成（安装包被杀软隔离了、起不来安装器…）：回到 ready 写明原因，服务端已经让位退出的话把它拉回来（bringManagedServerBack）。
// 不托管服务端（连远端 / 服务端没在跑）：照旧直接装。安装器统一交给小助手（launchInstaller）：等壳退出才装，装完把壳拉起来。
let pendingInstall = null;   // { version, hidden, requestedAt, goingAt, misses, timer }
let installAsking = false;   // 确认框开着：别再弹第二个

const hostsLocalServer = () => serverSpec().kind === 'managed' && Boolean(bridgeProc || adoptedRuntime);
// 还装得了：有下好的包，且状态是「可以装 / 等空闲 / 交接中」
const installReady = () => ['ready', 'waiting-idle', 'handing-off'].includes(updateState.state) && Boolean(updateState.file) && fs.existsSync(updateState.file);
// 去掉交接期间的附加字段（剩几轮、等到什么时候、上次没装成的说明）
function handoffFree(st) {
  const { live: _live, since: _since, deadline: _deadline, note: _note, noteAt: _noteAt, ...rest } = st || {};
  return rest;
}

// POST 本机服务端（带本机服务端令牌）。连不上 / 超时回 null；答了但不是 JSON 回 { status }。
async function bridgePostJson(pathname, body, timeoutMs = 5000) {
  const token = isServerRole() ? String(serverConfig().token || '') : '';
  try {
    const res = await fetch(bridgeUrl().replace(/\/$/, '') + pathname, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => null);
    return data ? { status: res.status, ...data } : { status: res.status };
  } catch { return null; }
}

// 服务端此刻在跑几轮（所有人的；/api/admin/service 的 liveTurns）。老服务端 / 连不上时退回托盘轮询看到的（只含本机管理员身份）。
async function serverLiveTurns() {
  const svc = await bridgeGet('/api/admin/service', 3000);
  if (svc && Number.isFinite(Number(svc.liveTurns))) return { live: Number(svc.liveTurns), svc };
  return { live: agentCounts.busy ? Math.max(1, agentCounts.runCount) : 0, svc: null };
}

// mode：'ask'（本机点的：要问就问）| 'idle' | 'now'；source：'user' | 'remote'（远程下发的：不弹框、装完静默回到托盘）
async function installUpdate({ mode = 'ask', source = 'user' } = {}) {
  if (!macShell.selfUpdates()) throw new Error(macShell.manualUpdateText(updateState.version || updateState.latest));
  // 已在交接（等空闲 / 服务端在退 / 正起安装器）：不再问、不覆盖；本机点「立即安装」= 升级为立即
  if (pendingInstall || installLaunching) {
    const p = pendingInstall;
    if (p && mode === 'now' && !p.goingAt) {
      // 当初选「空闲后」时定的是装完托盘待命；他此刻守在窗口前点「立即安装」，装完就该把窗口亮回来
      if (source === 'user') p.hidden = !(win && !win.isDestroyed() && win.isVisible());
      return beginServerHandoff('now');
    }
    const waiting = updateState.state === 'waiting-idle';
    return { ok: true, waiting, handingOff: !waiting, live: Number(updateState.live) || 0 };
  }
  if (installAsking) return { ok: false, busy: true };
  if (updateState.state !== 'ready' || !installReady()) throw new Error(t('暂无已下载的更新'));
  // 用户在窗口前点的、装完要不要把窗口亮回来：看他此刻是不是正看着；远程下发 / 等空闲（人可能早走了）一律托盘待命
  const hidden = source !== 'user' || !(win && !win.isDestroyed() && win.isVisible());
  if (!hostsLocalServer()) {
    const r = await launchInstaller({ hidden });
    if (!r.ok) throw new Error(r.error || t('暂无已下载的更新'));
    return r;
  }
  let live = 0;
  let choice = mode === 'now' ? updateGate.INSTALL_CHOICE.NOW : updateGate.INSTALL_CHOICE.IDLE;
  installAsking = true;
  try {
    live = (await serverLiveTurns()).live;
    const temporary = publicAddr.kind === 'temporary';
    if (mode === 'ask') {
      const prompt = updateGate.installPrompt({ name: shellTitle(), live, temporary });
      if (prompt) {
        const parent = win && !win.isDestroyed() && win.isVisible() ? win : undefined;
        const r = await dialog.showMessageBox(parent, prompt.options);
        choice = prompt.choices[r.response] || updateGate.INSTALL_CHOICE.CANCEL;
      }
    }
  } finally { installAsking = false; }
  if (choice === updateGate.INSTALL_CHOICE.CANCEL) return { ok: false, cancelled: true };
  // 问的工夫里别处（远程下发）已经开始交接了：不覆盖
  if (pendingInstall || installLaunching) return { ok: true, waiting: updateState.state === 'waiting-idle', handingOff: updateState.state !== 'waiting-idle', live: Number(updateState.live) || 0 };
  if (!installReady()) throw new Error(t('暂无已下载的更新'));
  // 要等空闲（有轮在跑）时人多半不会守着：装完托盘待命；没轮在跑 / 立即更新时按他此刻在不在窗口前
  pendingInstall = { version: updateState.version, hidden: choice === updateGate.INSTALL_CHOICE.IDLE && live > 0 ? true : hidden, requestedAt: 0, goingAt: 0, misses: 0, timer: null };
  return beginServerHandoff(choice === updateGate.INSTALL_CHOICE.NOW ? 'now' : 'idle');
}

// 请服务端停下来让位（见上）。
async function beginServerHandoff(mode) {
  const p = pendingInstall;
  if (!p) return { ok: false };
  p.requestedAt = Date.now();
  if (mode === 'now') {
    p.goingAt = Date.now();
    setUpdate({ ...handoffFree(updateState), state: 'handing-off' });
  }
  const r = await bridgePostJson('/api/admin/service/restart', { mode, reason: 'update', version: p.version || '' }, 8000);
  // 等回包的工夫里服务端已经退了、exit 处理接手去装了（立即更新常见）
  if (pendingInstall !== p) return { ok: true, waiting: false, handingOff: true };
  if (!r || r.error || r.status >= 400) {
    // 只有确知服务端已经不在了（端口拒绝连接）才直接装。没应答（忙、卡住）或答了却不接（没有守护进程、令牌不对）时：
    // 「立即更新」照用户的意思硬停后装；「空闲后」只在服务端说此刻没轮在跑时照装（没人可打断），否则这次不装、说明原因——
    // 别替用户打断别人正在跑的对话（远程下发的 idle 也一样）。
    const gone = !r && await waitForBridgeGone(2500);
    if (pendingInstall !== p) return { ok: true, waiting: false, handingOff: true };
    let direct = gone || mode === 'now';
    if (!direct && r) {
      const { live, svc } = await serverLiveTurns();
      direct = Boolean(svc) && live === 0;
      if (pendingInstall !== p) return { ok: true, waiting: false, handingOff: true };
    }
    log(`[update] 服务端没接下「${mode === 'now' ? '立即' : '空闲时'}更新」（${r ? (r.error || r.status) : (gone ? '已经退出' : '没应答')}）`
      + (direct ? '，直接装' : '，这次不装'));
    if (direct) return launchInstaller({ hidden: p.hidden });
    const note = r ? updateGate.ut('服务端未接受「空闲后自动更新」，本次未安装更新。可选择「立即更新」。') : updateGate.ut('服务端无响应，本次未安装更新。请稍后再次点击「一键更新」。');
    abandonPendingInstall(note);
    return { ok: false, error: note };
  }
  if (r.restart && r.restart.pending) {
    log(`[update] 还有 ${r.live || 0} 轮在跑，等它们跑完再装 ${p.version}`);
    // 截止时间以服务端为准：它之前已经挂着一个空闲重启时沿用原来的起点，会比「现在 + 30 分钟」早放弃
    const since = Number(r.restart.since) || Date.now();
    const deadline = Number(r.restart.deadline) || since + updateGate.IDLE_WAIT_MAX_MS;
    setUpdate({ ...handoffFree(updateState), state: 'waiting-idle', live: Number(r.live) || 0, since, deadline });
  } else {
    p.goingAt = p.goingAt || Date.now();
    if (updateState.state !== 'handing-off') setUpdate({ ...handoffFree(updateState), state: 'handing-off' });
    log('[update] 服务端正在排空退出，退了就装 ' + p.version);
  }
  watchServerHandoff();
  const waiting = Boolean(r.restart && r.restart.pending);
  return { ok: true, waiting, handingOff: !waiting, live: Number(r.live) || 0 };
}

// 等服务端让位期间每 4 秒看一眼：剩几轮（给设置页）、服务端那边是不是不等了、沿用来的实例是不是已经退了、退出卡住了没有。
// 定时器只认创建它的那次交接（p）：交接换了 / 清了就自己停。
function watchServerHandoff() {
  const p = pendingInstall;
  if (!p || p.timer) return;
  p.timer = setInterval(async () => {
    if (pendingInstall !== p) { clearInterval(p.timer); return; }
    if (p.busy) return;
    p.busy = true;
    try { await handoffTick(p); } finally { p.busy = false; }
  }, 4000);
  p.timer.unref?.();
}

async function handoffTick(p) {
  const svc = await bridgeGet('/api/admin/service', 3000);
  if (pendingInstall !== p) return;
  p.misses = svc ? 0 : p.misses + 1;
  const phase = updateGate.handoffPhase(svc, { misses: p.misses, requestedAt: p.requestedAt });
  if (phase === 'going' && !p.goingAt) {
    // 对话刚跑完、服务端动手了：撤不回了，设置页从「等 N 个对话」换成转圈
    p.goingAt = Date.now();
    if (updateState.state === 'waiting-idle') setUpdate({ ...handoffFree(updateState), state: 'handing-off' });
  }
  if (phase === 'waiting' && svc && updateState.state === 'waiting-idle') {
    const live = Number(svc.restart?.live ?? svc.liveTurns) || 0;
    const deadline = Number(svc.restart?.deadline) || updateState.deadline;
    if (live !== updateState.live || deadline !== updateState.deadline) {
      setUpdate({ ...updateState, live, deadline, since: Number(svc.restart?.since) || updateState.since });
    }
  }
  if (phase === 'dropped') {
    const expired = updateState.deadline && Date.now() >= updateState.deadline - 5000;
    abandonPendingInstall(expired ? updateGate.ut('等待 30 分钟后仍有对话在运行，本次未安装更新。请在空闲时再次点击「一键更新」，或选择「立即更新」。') : updateGate.ut('服务端已取消等待，本次未安装更新。'));
    return;
  }
  // 自己拉起的实例退出时由 exit 处理接手（serverExitedForInstall）；这里兜两种：沿用来的实例（收不到 exit）已经连不上了，
  // 或服务端说在走却 45 秒还没退（排空卡住）——硬停后照装。
  const stuck = p.goingAt && Date.now() - p.goingAt > 45_000;
  // 「连不上」要是端口真关了（拒绝连接）才算走了——一时卡住（超时）不算，别在它还有轮在跑时就去装
  const gone = phase === 'gone' && !bridgeProc && await waitForBridgeGone(2500);
  if (pendingInstall !== p) return;
  if (gone || stuck) {
    clearInterval(p.timer);
    log(stuck ? '[update] 服务端 45 秒还没退出，硬停后装更新' : '[update] 本机服务端已经退出，开始装更新');
    // 装不成时 launchInstaller 自己兜底：回到 ready、写明原因、把服务端拉回来
    await launchInstaller({ hidden: p.hidden }).catch((error) => log('[update] 起安装器失败：' + error.message));
  }
}

function clearPendingInstall() {
  if (pendingInstall?.timer) clearInterval(pendingInstall.timer);
  pendingInstall = null;
}

// 不装了（用户取消 / 服务端那边不等了 / 装不成）：回到 ready（包还在）或 none，下次点「一键更新」再来。
// note：写给设置页的中性说明（带时间，设置页过一天就不再显示；下次开始交接时清掉）；用户自己点的取消不写。
function abandonPendingInstall(note = '') {
  clearPendingInstall();
  const stamp = note ? { note, noteAt: Date.now() } : {};
  if (updateState.state === 'waiting-idle' || updateState.state === 'handing-off') {
    const rest = handoffFree(updateState);
    setUpdate({ ...rest, state: rest.file && fs.existsSync(rest.file) ? 'ready' : 'none', ...stamp });
  } else if (note && updateState.state === 'ready') setUpdate({ ...handoffFree(updateState), ...stamp });
  if (note) log('[update] ' + note);
}

// 设置页「取消等待」：服务端那边的空闲重启一并撤掉（不然它跑完照样重启一次，只是不装）。
// 服务端已经在排空退出（选了立即更新 / 对话刚好跑完）时撤不回了：它照样会退，这时清掉交接只会落得「对话断了、更新也没装」。
async function cancelPendingInstall() {
  if (!pendingInstall && updateState.state !== 'waiting-idle') return { ok: true };
  const refuse = () => ({ ok: false, error: updateGate.ut('服务端正在退出以安装更新，无法取消。') });
  if (installLaunching || pendingInstall?.goingAt || updateState.state === 'handing-off') return refuse();
  const r = await bridgePostJson('/api/admin/service/restart', { mode: 'cancel' }, 5000);
  if (r && r.restart && r.restart.going && pendingInstall) {
    // 撤的那一下服务端刚好动手了
    pendingInstall.goingAt = pendingInstall.goingAt || Date.now();
    if (updateState.state === 'waiting-idle') setUpdate({ ...handoffFree(updateState), state: 'handing-off' });
    return refuse();
  }
  if (installLaunching || pendingInstall?.goingAt) return refuse();
  log('[update] 用户取消了等空闲装更新');
  abandonPendingInstall('');
  return { ok: true };
}

// 自己拉起的本机服务端退出了（launchOwnRuntime 的 exit 处理先问这里）：在等它让位装更新的话，接手去装，不按守护重拉。
// 返回 false = 不接手（交给守护照常重拉）。
function serverExitedForInstall(code) {
  if (!pendingInstall) return false;
  // 接手前先确认还装得了：安装包没了（杀软隔离）、状态被改掉了，就别接——不然服务端就此没人拉
  if (!installReady()) {
    abandonPendingInstall(updateGate.ut('已下载的更新文件丢失，可能已被杀毒软件隔离。本次未安装更新，服务端将照常重启。'));
    return false;
  }
  log(`[update] 本机服务端已退出（${code ?? 'unknown'}），开始装更新 ${pendingInstall.version}`);
  // 装不成时 launchInstaller 自己兜底（回到 ready、把服务端拉回来）
  launchInstaller({ hidden: pendingInstall.hidden }).catch((error) => log('[update] 起安装器失败：' + error.message));
  return true;
}

// 装不成之后把本机服务端拉回来（S1-5）：它已经为装更新让位退出了（或刚被 launchInstaller 停掉），这时不拉就没人拉——
// 托管服务端的电脑就此离线，外面的手机和网页都连不回来。自己拉起的实例还活着（排空卡住）时不动它：它退出时 exit 处理照常守护重拉；
// 端口上还有别的实例在应答（沿用来的没退）也不动。
async function bringManagedServerBack(code = SUPERVISE_REQUESTED_CODE) {
  if (isQuitting || serverSpec().kind !== 'managed' || bridgeProc || superviseTimer || superviseRelaunching) return;
  if (await probeBridge()) return;
  if (isQuitting || bridgeProc || superviseTimer || superviseRelaunching) return;
  log('[update] 这次没装成，把本机服务端拉回来');
  await superviseManagedExit(code);
}

// 交给小助手装（update-gate.cjs 的 relaunchHelper）：它等本壳退出才起 /VERYSILENT 安装器，装完写回执、把壳拉起来（--hidden）。
// 起不来小助手（PowerShell 被策略禁了、杀软拦了之类）就退回老路：壳直接起安装器（装完不会自动回来）。
// 返回 { ok:true } | { ok:false, error }：装不成时自己收尾（状态回到 ready 并写明原因；本机服务端已经停了的话拉回来），调用方不用再管。
let installLaunching = false;
async function launchInstaller(opts = {}) {
  if (installLaunching) return { ok: true, already: true };
  const run = { stopped: false };   // 停过服务端、设过 isQuitting：失败时要还原
  const fail = (reason) => {
    installLaunching = false;
    if (run.stopped) isQuitting = false;
    abandonPendingInstall(reason);
    bringManagedServerBack().catch((error) => log('[update] 拉回本机服务端失败：' + (error?.message || error)));
    return { ok: false, error: reason };
  };
  // 任何意外出口都走 fail：别留下 installLaunching / isQuitting 卡在 true、服务端停着没人拉
  try { return await launchInstallerNow(opts, run, fail); }
  catch (error) {
    log('[update] 起安装器出错：' + (error?.stack || error?.message || error));
    return fail(updateGate.ut('安装程序启动失败，本次未安装更新。'));
  }
}

async function launchInstallerNow({ hidden = true } = {}, run, fail) {
  if (!installReady()) {
    return fail(updateState.file && !fs.existsSync(updateState.file)
      ? updateGate.ut('已下载的更新文件丢失，可能已被杀毒软件隔离。本次未安装更新，服务端将照常重启。')
      : t('暂无已下载的更新'));
  }
  installLaunching = true;
  clearPendingInstall();
  if (updateState.state !== 'handing-off') setUpdate({ ...handoffFree(updateState), state: 'handing-off' });
  // 装前先把本机服务端的 node 树杀干净并等句柄释放：Inno 静默安装若撞上还占着资源文件的
  // node，覆盖 public/app 会失败——出现「新 index.html 装上了，但它引用的新 JS 没写进去」的
  // 半截安装 → 打开就黑屏（一台 VPS 上实测）。先杀再等，配合安装器自带的 kill-stale 双保险。
  // 走到这里时服务端多半已经自己排空退出了（空闲时更新 / 立即更新），stopBridge 只是收尾。
  isQuitting = true;
  run.stopped = true;
  stopBridge();
  await new Promise((r) => setTimeout(r, 800));
  // /LOG 不是可选的诊断，是这条路上唯一的黑匣子：/SUPPRESSMSGBOXES 在
  // 「中止/重试/忽略」上默认选**中止**，所以任何一个文件被占用都会让整包安装原地回滚，
  // 而我们早就 quit 了，没人看得到退出码——表现就是「更新完还是旧版，且毫无报错」。回执里另记安装器的退出码。
  const dir = path.join(CLIENT_HOME, 'updates');
  const installLog = path.join(dir, 'install.log');
  const receipt = path.join(dir, 'receipt.json');
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  try { fs.rmSync(receipt, { force: true }); } catch {}
  // 用户守在窗口前点的更新用 /SILENT，露出安装进度：窗口一关什么都不剩，人会以为没反应再去点图标。没人看着的照旧全静默
  const silent = hidden ? '/VERYSILENT' : '/SILENT';
  // 壳退出后才装，所以不要 /RESTARTAPPLICATIONS（Restart Manager 没有可重启的；拉起交给小助手，免得拉两个）
  const installerArgs = `${silent} /SUPPRESSMSGBOXES /NORESTART /CLOSEAPPLICATIONS /LOG="${installLog}"`;
  let viaHelper = false;
  if (process.platform === 'win32') {
    let helper = null;
    try {
      helper = updateGate.relaunchHelper({
        dir,
        waitPid: process.pid,
        installer: updateState.file,
        installerArgs,
        receipt,
        version: updateState.version,
        // 开发直跑（没打包）没有可拉起的安装版 exe：只装不拉
        relaunch: app.isPackaged ? { exe: process.execPath, args: hidden ? ['--hidden'] : [] } : null,
        powershell: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      });
      updateGate.writeHelperFiles(helper);
      // 拉起的新壳继承小助手的环境：本进程给自己的设备浏览器栈改过的几个变量（同 launchOwnRuntime 剔的那几个）和
      // Chromium 崩溃上报的管道名（指向本进程那个已经退了的 crashpad）都不能带过去
      const env = { ...process.env };
      for (const k of ['BRIDGE_DATA_ROOT', 'BRIDGE_DESKTOP_BROKER', 'BRIDGE_DESKTOP_CDP_PORT', 'CHROME_CRASHPAD_PIPE_NAME', 'ELECTRON_RUN_AS_NODE']) delete env[k];
      // 外层不能 detached（见 relaunchHelper 头注释）：等它起好内层、内层报到后退出（退出码 0），最多 25 秒（外层自己最多等 15 秒）
      const child = spawn(helper.file, helper.args, { stdio: 'ignore', windowsHide: true, env });
      const code = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { try { child.kill(); } catch {} reject(new Error('外层 25 秒没退出')); }, 25_000);
        child.once('error', (error) => { clearTimeout(timer); reject(error); });
        child.once('exit', (c) => { clearTimeout(timer); resolve(c); });
      });
      if (code !== 0) throw new Error('外层退出码 ' + code);
      viaHelper = true;
      log(`[update] 小助手已起：等壳退出后装 ${updateState.version}，装完${hidden ? '在托盘' : '打开窗口'}拉起`);
    } catch (error) {
      // 内层万一晚到（杀软扫描拖住了）：留个作废标记，它等壳退出后看见就不装、不拉，免得和下面直接起的安装器撞车
      if (helper) { try { fs.writeFileSync(helper.cancel, 'fallback'); } catch {} }
      log('[update] 起不来装更新的小助手，退回直接起安装器（装完不会自动拉起）：' + (error?.message || error));
    }
  }
  if (!viaHelper) {
    // 等到确实起来了（spawn 事件）才退壳：起不来（被拦、文件被占）就别退，回到 ready、把服务端拉回来
    const spawnError = await new Promise((resolve) => {
      let child;
      try {
        child = spawn(updateState.file, [
          silent, '/SUPPRESSMSGBOXES', '/NORESTART', '/CLOSEAPPLICATIONS', '/RESTARTAPPLICATIONS',
          '/LOG=' + installLog,
        ], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        });
      } catch (error) { resolve(error); return; }
      child.on('error', (error) => resolve(error));
      child.once('spawn', () => { child.unref(); resolve(null); });
    });
    if (spawnError) {
      log('[update] 起安装器失败：' + (spawnError.message || spawnError));
      return fail(updateGate.ut('安装程序启动失败，本次未安装更新。'));
    }
  }
  // 记下「这次想装的是哪一版」：下次启动拿它和真实 version.json 对账，装没装上一目了然。
  const rest = handoffFree(updateState);
  setUpdate({ ...rest, state: 'installing', attempted: updateState.version, logFile: installLog, receipt: viaHelper ? receipt : '', launchedAt: Date.now(), hosting: serverSpec().kind === 'managed' });
  setTimeout(() => { app.quit(); }, 450);
  return { ok: true };
}

// 打包后图标在 installer\bridge-client.ico（make-installer 从 assets 拷入 staging）；
// 开发直跑（含附着形态）没有 staging，用仓库里的 assets 原件。
function appIconPath() {
  const staged = path.join(INSTALL_ROOT, 'installer', 'bridge-client.ico');
  return fs.existsSync(staged) ? staged : path.join(INSTALL_ROOT, 'installer', 'assets', 'bridge-client.ico');
}

// —— 窗口位置/大小记忆 ——
// 桌面 app 的基本礼貌：上次拉多大、放哪儿、有没有最大化，下次开还是那样。
// 显示器拔掉/分辨率变了会让存下的坐标落到屏幕外，恢复前按「与某块屏有交集」校验，
// 不通过就退回默认居中。
const WIN_DEFAULT = { width: 1380, height: 900 };
function loadWindowState() {
  const s = loadJson(WINDOW_STATE_PATH, {});
  const out = { ...WIN_DEFAULT, maximized: !!s.maximized };
  const w = Math.round(Number(s.width) || 0);
  const h = Math.round(Number(s.height) || 0);
  if (w >= 860 && h >= 620) { out.width = w; out.height = h; }
  const x = Math.round(Number(s.x));
  const y = Math.round(Number(s.y));
  if (Number.isFinite(x) && Number.isFinite(y)) {
    try {
      const { screen } = require('electron');
      const visible = screen.getAllDisplays().some((d) => {
        const a = d.workArea;
        // 至少露出一角（标题栏可抓）才算还在屏幕上
        return x + out.width > a.x + 40 && x < a.x + a.width - 40 && y + 40 > a.y && y < a.y + a.height - 40;
      });
      if (visible) { out.x = x; out.y = y; }
    } catch {}
  }
  return out;
}
let winStateTimer = null;
let restoredBounds = null;   // 本次启动恢复出来的几何；用户真动过窗口才覆盖写盘
function saveWindowState() {
  if (!win || win.isDestroyed() || win.isMinimized()) return;
  try {
    const maximized = win.isMaximized() || win.isFullScreen();
    // 最大化时 getBounds 返回的是最大化后的尺寸，会把「还原尺寸」冲掉——用 normal bounds。
    // 存的是【窗口】尺寸，创建时也按窗口尺寸给（useContentSize 默认 false），两边同一把尺，
    // 否则每次开关都差个边框宽度、窗口一次比一次大。
    const b = win.getNormalBounds ? win.getNormalBounds() : win.getBounds();
    // 创建时给的是「窗口尺寸」，getNormalBounds 回来会因 DPI 取整差个一两像素；
    // 原样回写会让窗口每开一次胖 2px。差 ≤4px 视为没动过，保留原值。
    if (restoredBounds && maximized === restoredBounds.maximized
      && ['x', 'y', 'width', 'height'].every((k) => Math.abs((b[k] ?? 0) - (restoredBounds[k] ?? b[k] ?? 0)) <= 4)) return;
    fs.mkdirSync(path.dirname(WINDOW_STATE_PATH), { recursive: true });
    const prev = loadJson(WINDOW_STATE_PATH, {});
    const next = prev && typeof prev === 'object' ? { ...prev, ...b, maximized } : { ...b, maximized };
    fs.writeFileSync(WINDOW_STATE_PATH, JSON.stringify(next, null, 2));
  } catch { /* 记不住不影响用 */ }
}
function scheduleSaveWindowState() {
  clearTimeout(winStateTimer);
  winStateTimer = setTimeout(saveWindowState, 500);
  winStateTimer.unref?.();
}

// ── 主窗口加载失败的自愈（T6）：落在错误页上就按 1s→2s→…→15s 探活，服务回来立刻重载 ──
let mainLoadFailed = false;
let mainRetryTimer = null;
let mainRetryAttempt = 0;
const mainCrashTimes = [];
const rendererErrorLog = { minute: 0, count: 0 };

// 日志里的网址打码：设备能力地址 /d/<令牌>、查询串里的 token / key / auth
function redactUrl(text) {
  return String(text || '')
    .replace(/\/d\/[\w-]{12,}/g, '/d/…')
    .replace(/([?&](?:token|key|auth|access_token|ticket)[^=&\s]*=)[^&\s]+/gi, '$1…');
}

function clearMainRetry() {
  if (mainRetryTimer) clearTimeout(mainRetryTimer);
  mainRetryTimer = null;
}

function scheduleMainRetry() {
  if (mainRetryTimer || isQuitting) return;
  const delay = Math.min(15_000, 1000 * 2 ** Math.min(4, mainRetryAttempt++));
  mainRetryTimer = setTimeout(async () => {
    mainRetryTimer = null;
    if (!win || win.isDestroyed() || isQuitting || !mainLoadFailed) return;
    if (await probeBridge()) {
      log('[window] 服务可达，主窗口重新加载');
      win.loadURL(bridgeUrl()).catch(() => {});   // 再失败会再进 did-fail-load → 再排一次
    } else scheduleMainRetry();
  }, delay);
  mainRetryTimer.unref?.();
}

// 服务回来了：主窗口上次加载服务端页面失败（停在 Chromium 错误页上）就拉回真页面。
// 只看 mainLoadFailed：落在错误页时 webContents.getURL() 仍是那个失败的 http 地址（只有页面里的
// location.href 才是 chrome-error://chromewebdata/），按 URL 前缀判断永远不成立（Electron 42 实测）。
function reloadMainIfStranded() {
  if (!win || win.isDestroyed()) return;
  let url = '';
  try { url = win.webContents.getURL(); } catch {}
  const stranded = mainLoadFailed && (!url || sameServerOrigin(url));
  if (!stranded) return;
  clearMainRetry();
  log('[window] 服务回来了，主窗口从错误页重新加载');
  win.loadURL(bridgeUrl()).catch(() => {});
}

function windowAttention(targetWin = win) {
  const w = targetWin && !targetWin.isDestroyed() ? targetWin : null;
  if (!w) return { focused: false, visible: false };
  return { focused: w.isFocused(), visible: w.isVisible() && !w.isMinimized() };
}

// opts（只有 recreateMainWindow 用）：show = 建好要不要亮出来（沿用旧窗口的可见性）；url = 直接载这个服务端页面而不是启动页
function createWindow(opts = null) {
  const provisioned = isProvisioned();
  silentStart = opts ? !opts.show : startHidden() && provisioned;
  const appIcon = appIconPath();
  const winState = loadWindowState();
  restoredBounds = { x: winState.x, y: winState.y, width: winState.width, height: winState.height, maximized: winState.maximized };
  const wco = WCO_ENABLED && serverHas('wco');
  winWco = wco;
  win = new BrowserWindow({
    width: winState.width,
    height: winState.height,
    ...(winState.x != null ? { x: winState.x, y: winState.y } : {}),
    minWidth: 860,
    minHeight: 620,
    show: false,
    title: shellTitle(),
    ...(fs.existsSync(appIcon) ? { icon: appIcon } : {}),
    // 首帧之前的底色按系统深浅色（与本地页 ink.css 同一对颜色）：深色系统下不再先闪一下白
    backgroundColor: themeBg(),
    autoHideMenuBar: true,
    // WCO：隐藏系统标题栏、保留原生窗控按钮（色值随前端主题经 chrome:overlay 同步）。
    // 初始按本地页（启动页 / 连接页 / 设置向导，跟随系统深浅色）配色；color 带 alpha=按钮条透明、悬浮在页面之上。
    ...(wco ? macChrome.frameOptions({
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#00000000', symbolColor: themeBg() === '#100f0d' ? '#ebe5d8' : '#5b5b57', height: WCO_HEIGHT },
    }) : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // 附着形态没有壳自更新（bridge 工程用 git 维护），preload 据此不暴露 updates 桥。
      // --bridge-wco：告知 preload/前端本窗口是 frameless+WCO，需要自绘标题栏与拖拽区。
      additionalArguments: [
        ...(isAttach() ? ['--bridge-attach'] : []),
        ...(wco ? ['--bridge-wco'] : []),
      ],
      backgroundThrottling: true,
    },
  });
  win.__hasWco = wco;
  macChrome.attach(win);
  macWindows.attachWindow(win, { isMain: true });
  // macOS：首次加载卡死时重发；救回来的那次 ready-to-show 可能已被吞掉，载完兜底亮窗；救不回来放出系统窗控
  const created = win;
  const reveal = () => { if (!SMOKE_MODE && !silentStart && !created.isDestroyed() && !created.isVisible()) created.show(); };
  loadWatchdog?.watch(win, { name: 'main', onRecovered: reveal, onGiveUp: () => { macChrome.fallback(created); reveal(); } });
  win.removeMenu();
  // 宿主 UI 恒定 zoom 1。Chromium 按 origin 存 zoom 且同 session 共享，万一有谁
  // （面板缩放、误触 Ctrl+滚轮）把这个 origin 缩过，这里每次加载都拨回来。
  win.webContents.on('did-finish-load', () => {
    try { win.webContents.setZoomFactor(1); } catch { /* 窗口已关 */ }
    // 服务端页面载好（可能刚登录完）：看看要不要把这台电脑登记成设备
    // 页面加载完 = 可能刚重新登录：被吊销后的「暂停自动登记」解开再试一次（服务端会按这次登录是不是吊销之后的来决定）
    try { if (sameServerOrigin(win.webContents.getURL()) && !mainLoadFailed) { deviceRegHold = ''; ensureDeviceRegistered().catch(() => {}); } } catch {}
  });
  // ── 加载失败 / 渲染崩溃 / 卡死：自愈与留痕（T6）──
  // 服务端重启期间，网页的 staleGuard 碰上懒加载 chunk 失败会 location.reload()，重载时服务还没起来，
  // 整窗就停在 Chromium 错误页上——以前没有任何东西会把它拉回来，渲染端的报错也不落盘。
  // 成功的判据是 did-navigate：它只在主框架真的提交了一个页面时触发，Chromium 错误页不触发。
  // 不能用 did-finish-load：加载失败时事件顺序是 did-fail-load → did-finish-load（错误页也算载完）→ did-stop-loading，
  // 而且 getURL() 还是那个失败的地址——拿它清标记，刚排上的重试当场就被取消了（Electron 42 实测）。
  win.webContents.on('did-navigate', () => {
    mainLoadFailed = false;
    mainRetryAttempt = 0;
    clearMainRetry();
  });
  win.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (isMainFrame === false || code === -3) return;   // 子资源失败 / 主动中止的导航不算整页坏掉
    log(`[window] 主窗口加载失败 ${code} ${desc} ${redactUrl(url)}`);
    if (!sameServerOrigin(url)) return;                 // 本包自带的本地页坏了，重试也没用
    mainLoadFailed = true;
    scheduleMainRetry();
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    log(`[window] 主窗口渲染进程退出：${details?.reason}（exitCode ${details?.exitCode}）`);
    if (isQuitting || details?.reason === 'clean-exit') return;
    const now = Date.now();
    while (mainCrashTimes.length && now - mainCrashTimes[0] > 60_000) mainCrashTimes.shift();
    if (mainCrashTimes.length >= 3) { log('[window] 一分钟内已崩溃 3 次，不再自动重载（托盘「显示」或重新连接后再试）'); return; }
    mainCrashTimes.push(now);
    macWindows.onRendererGone(win, details);
    const timer = setTimeout(() => { try { if (win && !win.isDestroyed()) win.webContents.reload(); } catch {} }, 1000);
    timer.unref?.();
  });
  win.on('unresponsive', () => log('[window] 主窗口无响应'));
  win.on('responsive', () => log('[window] 主窗口恢复响应'));
  // 渲染端的报错进 desktop.log 的 [renderer] 分类：每分钟最多 20 条，网址里的令牌打码
  win.webContents.on('console-message', (event, ...legacy) => {
    const level = event?.level ?? legacy[0];
    if (level !== 'error' && level !== 3) return;
    const minute = Math.floor(Date.now() / 60_000);
    if (rendererErrorLog.minute !== minute) { rendererErrorLog.minute = minute; rendererErrorLog.count = 0; }
    if (++rendererErrorLog.count > 20) return;
    const message = String(event?.message ?? legacy[1] ?? '');
    const source = String(event?.sourceId ?? legacy[3] ?? '');
    const line = event?.lineNumber ?? legacy[2] ?? '';
    log(`[renderer] ${redactUrl(message).slice(0, 500)}${source ? `（${redactUrl(source).slice(-100)}:${line}）` : ''}`);
  });
  // 前端的常驻动画（壁纸、玻璃 Dock）据此在窗口失焦 / 被挡住时降帧（T8）：全局关了遮挡检测（renderHost 要持续出帧），
  // 页面拿不到「被遮住」的信号，只能靠壳告诉它。
  const attention = () => {
    if (!win || win.isDestroyed()) return;
    try { send('window:attention', windowAttention()); } catch {}
  };
  for (const ev of ['focus', 'blur', 'minimize', 'restore', 'show', 'hide']) win.on(ev, attention);
  // 主窗口只在本包自带的页面与当前服务端之间走动；别的地址交给系统浏览器——preload 的整套本机能力不能落到别的网站手里。
  const guardNav = (event, url) => {
    if (trustedPageUrl(url)) return;
    event.preventDefault();
    if (/^https?:/i.test(url)) shell.openExternal(url).catch(() => {});
  };
  win.webContents.on('will-navigate', guardNav);
  win.webContents.on('will-redirect', guardNav);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.on('close', (event) => {
    if (!isQuitting) { event.preventDefault(); hideBrowserViews(false); macApp.hideWindow(win); }
  });
  // 主窗藏起来时，挂着的视图停回 renderHost（继续渲染，远端/agent 不断帧），
  // 但记住它是谁；主窗回来再挂回原面板位置。
  let restoreTarget = '';
  win.on('hide', () => { restoreTarget = mountedTarget; hideBrowserViews(false); });
  win.on('show', () => {
    const entry = restoreTarget ? browserViews.get(restoreTarget) : null;
    if (entry) {
      mountBrowser(restoreTarget, entry.panelBox || { x: 0, y: 0, width: entry.logicalW, height: entry.logicalH },
        entry.wantVp || undefined).catch(() => {});
    }
    restoreTarget = '';
  });
  // 换窗（recreateMainWindow）时旧窗口的 closed 可能晚于新窗口建好才到：只清自己
  const self = win;
  for (const ev of ['show', 'hide']) win.on(ev, () => macWindows.onWindowsChanged());
  win.on('closed', () => { if (win === self) win = null; macWindows.onWindowsChanged(); });
  // 位置/大小/最大化态记忆（防抖写盘；关窗那次同步落一遍免得丢最后一次调整）
  if (winState.maximized) win.maximize();
  for (const ev of ['resize', 'move', 'maximize', 'unmaximize']) win.on(ev, scheduleSaveWindowState);
  win.on('close', saveWindowState);
  // 就绪过直接进启动页；还没选服务器、或本机自带服务端还没初始化，都进向导（「你好」里二选一，11-27 连接页并进了向导）。全程不碰终端。
  // 连本机工程（attach）永远走启动页（isProvisioned 对 attach 恒真）：配置缺失由 attachHostBridge 在启动页报错，绝不让向导「重新初始化」那份工程。
  const page = provisioned ? 'boot.html' : 'server-setup.html';
  // ?lang=：打开那一刻的界面语言（本地页面的兜底；以 BridgeDesktop.i18n.lang() 为准，见 i18n.cjs）。
  if (opts?.url && sameServerOrigin(opts.url)) win.loadURL(opts.url).catch(() => {});
  else win.loadFile(path.join(__dirname, page), { query: { lang: i18n.getLang() } });
  if (!SMOKE_MODE && !silentStart) win.once('ready-to-show', () => win.show());
}

// ── 托盘右键面板（tray-menu.cjs / tray-menu.html）──
// buildTrayModel 只拼数据（状态头 / 急停条 / 分组），点了什么回一个 id 给 runTrayAction；
// 面板起不来时同一份模型转成原生菜单（toNativeTemplate）兜底。
let trayIconUrl = '';
function trayIconDataUrl() {
  if (trayIconUrl) return trayIconUrl;
  try {
    const image = macApp.panelLogo({ nativeImage }) || nativeImage.createFromPath(appIconPath());
    if (!image.isEmpty()) trayIconUrl = image.resize({ width: 68, height: 68, quality: 'best' }).toDataURL();
  } catch {}
  return trayIconUrl;
}

function trayStatus() {
  if (runtimeState.state === 'error') return { tone: 'err', sub: runtimeState.message || t('服务端异常') };
  if (bridgeDownSince) return { tone: 'err', sub: t('服务无响应') };
  if (runtimeState.state === 'starting') return { tone: 'warn', sub: runtimeState.message || t('正在连接…') };
  if (localPcPublicState().active) return { tone: 'busy', sub: t('{name} 正在使用此电脑', { name: localPcSourceName(localPcState.source) }) };
  if (agentCounts.askCount > 0) return { tone: 'busy', sub: t('{n} 个问题待回复', { n: agentCounts.askCount }) };
  if (agentCounts.busy) return { tone: 'busy', sub: t('{n} 个任务进行中', { n: Math.max(1, agentCounts.runCount) }) };
  if (runtimeState.state === 'ready') return { tone: 'ok', sub: t('运行中') };
  return { tone: '', sub: runtimeState.message || t('未连接') };
}

// 托盘标题：连本机工程叫「bridge 主机」，自带服务端叫「bridge 服务端」，连远端就是「bridge」。
function shellTitle() {
  const kind = serverSpec().kind;
  return kind === 'attach' ? t('Bridge 主机') : kind === 'managed' ? t('Bridge 服务端') : t('bridge');
}

// 「这台电脑」在设备通道上的状态，一行话
function deviceLine() {
  const st = deviceAgent ? deviceAgent.status() : null;
  if (configuredLocalPcMode() === 'off') return t('agent 无法操作此电脑');
  if (!st || !st.registered) return t('登录后自动连接');
  if (st.connected) return t('已连接，agent 可使用此电脑');
  return st.error ? t('正在重新连接：{reason}', { reason: clipText(st.error, 24) }) : t('正在连接…');
}

function buildTrayModel() {
  const role = shellTitle();
  const model = {
    head: {
      title: role, icon: trayIconDataUrl(), action: 'show', ...trayStatus(),
      actionLabel: t('显示 {name}', { name: role }),
    },
    alerts: [],
    sections: [],
    version: 'v' + currentVersion().version,
    quit: { id: 'quit', label: t('退出') },
  };
  if (localPcPublicState().active) model.alerts.push({ id: 'stop-local', label: t('立即停止'), sub: t('agent 正在使用此电脑') });
  if (containerPackage) model.alerts.push({ id: 'env-container', label: t('客户端正运行于其他应用的沙箱中'), sub: t('设置将保存到沙箱副本，请从「开始」菜单重新打开') });

  const macUpdateItem = macUpdate.trayItem();   // macOS 有新版时的一条提示；其它平台恒为 null
  if (macUpdateItem) model.sections.push({ items: [macUpdateItem] });
  if (macShell.isMac() && serverOrigin()) {
    model.sections.push({ items: [
      { id: 'mac-new-window', icon: 'window', label: t('新建窗口') },
      { id: 'mac-duplicate-window', icon: 'window', label: t('复制当前窗口') },
      { id: 'mac-screenshot', icon: 'screen', label: t('截图') },
    ] });
  }
  model.sections.push({ items: [
    // 服务停了照样能开——它不走 bridge，是这个 app 自己的窗口。本机服务端才有可管的东西。
    ...(isServerRole() ? [{ id: 'console', icon: 'console', label: t('服务控制台') }] : []),
    { id: 'restart-runtime', icon: 'restart', label: serverSpec().kind === 'managed' ? t('重新启动本机服务端') : t('重新连接服务端') },
    { id: 'server', icon: 'link', label: t('更换服务器…'), sub: serverOrigin() || t('未连接服务器') },
  ] });
  if (isServerRole()) {
    const managed = serverSpec().kind === 'managed' && isServerInitialized();
    const host = [
      // 本机服务端：访问令牌与地址随时能再看（S6），工作空间 / 端口 / Claude 账号随时能回向导改
      // 公网地址常显在这一行（S1-1：临时地址重启会换，换了另有系统通知，见 pollPublicAddress）
      ...(managed ? [{ id: 'server-access', icon: 'link', label: t('访问信息…'), sub: publicAddr.origin
        ? (publicAddr.kind === 'temporary' ? t('临时地址 {url}', { url: publicAddr.origin.replace(/^https?:\/\//, '') }) : publicAddr.origin.replace(/^https?:\/\//, ''))
        : '' }] : []),
      { id: 'workspace', icon: 'folder', label: t('打开工作空间') },
      { id: 'data-dir', icon: 'data', label: isAttach() ? t('打开 Bridge 工程目录') : t('打开数据目录') },
      ...(managed ? [{ id: 'server-setup', icon: 'server', label: t('重新配置…') }] : []),
      // S1-3：这台电脑当服务器，插着电就别闲置睡眠（默认开；用电池时照常睡）
      ...(managed ? [{
        id: 'keep-online', kind: 'toggle', icon: 'power', label: t('插电时保持在线'), checked: keepOnlineEnabled(),
        sub: keepOnline.keepOnlineLine({ enabled: keepOnlineEnabled(), onBattery: onBatteryPower() === true, acSleepMin: sleepPlan.cachedAcMinutes() }),
      }] : []),
    ];
    if (isAttach()) {
      // 本机工程的维护动作走工程自带的 admin.ps1——与手工维护同一只手。
      host.push(
        { id: 'restart-host', icon: 'server', label: t('重启 Bridge 服务'), sub: t('所有在线设备将短暂断开连接') },
        { id: 'restart-tunnel', icon: 'cloud', label: t('重启 Cloudflare 隧道') },
      );
    }
    model.sections.push({ label: t('本机服务端'), items: host });
  }

  const localMode = configuredLocalPcMode();
  const modeSub = {
    off: t('agent 无法查看或操作此电脑'),
    observe: t('可查看屏幕，操作前需确认'),
    control: t('可直接使用鼠标、键盘、命令和文件'),
  };
  model.sections.push({ label: t('此电脑'), items: [
    {
      id: 'local-pc', kind: 'segment', icon: 'agent', label: t('agent 权限'), value: localMode, sub: modeSub[localMode] || '',
      options: [
        { value: 'off', label: t('关闭') },
        { value: 'observe', label: t('观察') },
        { value: 'control', label: t('控制'), hot: true },
      ],
    },
    { id: 'device', icon: 'screen', label: t('设备通道'), sub: deviceLine() },
    webBridgeTrayItem(),
    { id: 'notify', kind: 'toggle', icon: 'bell', label: t('任务完成与提问提醒'), checked: notifyTasksEnabled() },
  ] });
  return model;
}

function runTrayAction(id, value) {
  switch (id) {
    case 'show': showMainWindow(); return;
    case 'console': showConsoleWindow('托盘'); return;
    case 'restart-runtime': return startBridge().catch((error) => setRuntime('error', error.message));
    case 'server': return showConnectPage();
    case 'workspace': return shell.openPath(resolveWorkspace('').root);
    case 'data-dir': return shell.openPath(isAttach() ? attachRoot() : path.join(CLIENT_HOME, 'data'));
    case 'server-access': return openServerSetup('access');
    case 'server-setup': return openServerSetup('edit');
    case 'restart-host': return restartHostBridge();
    case 'restart-tunnel': return runAdmin('restart-tunnel');
    case 'device': deviceRegHold = ''; return ensureDeviceRegistered().then(() => refreshTray()).catch(() => {});
    case 'web-bridge': return guideWebBridgeInstall();
    case 'notify': setNotifyTasks(Boolean(value)); return;
    case 'keep-online': setKeepOnline(Boolean(value)); return;
    case 'local-pc': return requestLocalPcMode(String(value)).finally(() => refreshTray());
    case 'stop-local': return stopLocalPc();
    case 'env-container': return explainContainer();
    case 'quit': return requestQuit();
    case macUpdateFlow.ITEM_ID: return macUpdate.open();
    case 'mac-new-window': macWindows.openHomeWindow(); return;
    case 'mac-duplicate-window': macWindows.duplicateWindow().catch((error) => log('[mac-windows] 复制窗口失败：' + (error?.message || error))); return;
    case 'mac-screenshot': macScreenshot.capture({ mode: 'region' }).catch((error) => log('[mac-screenshot] 截图失败：' + (error?.message || error))); return;
    default: log('[tray] 未知动作 ' + id);
  }
}

// ── 退出 App 时本机服务端怎么办（S1-3：退出托盘 ≠ 停服）──
// 本包自带的服务端（managed）由壳托管（子进程 + 守护：BRIDGE_SUPERVISED=desktop，退出码 75 由 superviseManagedExit
// 立刻拉起、意外退出退避重启）。壳一退，这套托管就没了、服务端跟着停——所以本壳托管着在跑的本机服务端时，托盘「退出」
// 先问一句（server-process.cjs 的 quitPrompt）：默认按钮「隐藏到托盘」= 只收窗口，壳和服务端、守护、保持在线照旧；
// 真要停才点「退出并停止服务端」。设置页「退出前确认」关掉（或确认框里勾了「以后直接退出」）= 点「退出」直接退出并停服。
// 沿用来的实例（adoptedRuntime：上一个壳留下的，或第二批 S1-15 的计划任务 bridge-service 托管、BRIDGE_SUPERVISED=windows）
// 不归本壳托管，退出本来就不带走它（before-quit 的 stopBridge 对它是空操作），不用问。
const quitConfirmEnabled = () => clientConfig().localServer?.confirmQuit !== false;   // 默认开
function setQuitConfirm(enabled) {
  return Boolean(updateConfigFile(CONFIG_PATH, {}, (cfg) => ({
    ...cfg,
    localServer: { ...(cfg.localServer || {}), confirmQuit: !!enabled },
  }), '[quit] 写退出确认开关失败'));
}

async function localServerUsage() {
  const usage = { runs: agentCounts.busy ? Math.max(1, agentCounts.runCount) : 0, asks: agentCounts.askCount || 0, devices: 0 };
  const list = await bridgeGet('/api/devices?all=1', 2000);
  const self = deviceLink()?.deviceId || '';
  if (list && Array.isArray(list.devices)) usage.devices = list.devices.filter((d) => d && d.online && d.id !== self).length;
  return usage;
}

let quitAsking = false;
async function requestQuit() {
  if (quitAsking) return false;
  if (serverSpec().kind === 'managed' && bridgeProc && quitConfirmEnabled()) {
    quitAsking = true;
    try {
      const usage = await localServerUsage().catch(() => null);
      const r = await dialog.showMessageBox(serverProcess.quitPrompt({ name: shellTitle(), usage, temporary: publicAddr.kind === 'temporary' }));
      if (r.response === serverProcess.QUIT_CHOICE.HIDE) { hideToTray(); return false; }
      if (r.response !== serverProcess.QUIT_CHOICE.QUIT) return false;
      if (r.checkboxChecked) setQuitConfirm(false);
    } finally { quitAsking = false; }
  }
  isQuitting = true;
  app.quit();
  return true;
}

// 「隐藏到托盘」：和点窗口的 × 一样只收窗口（主窗口的 close 处理会把内嵌浏览器视图停回 renderHost），服务端照常在线
function hideToTray() {
  log('[quit] 隐藏到托盘：本机服务端继续运行');
  for (const w of [win, consoleWin, setupWin]) {
    if (!w || w.isDestroyed() || !w.isVisible()) continue;
    if (w === win) w.close(); else w.hide();
  }
}

// ── 这台电脑当服务器时保持在线（S1-3 / D11，判定与文案见 keep-online.cjs）──
// 只管本壳托管的本机服务端（managed）：在跑（含守护重启的间隙、沿用来的实例）+ 开关开着（默认开）+ 插着电 → 拦系统空闲睡眠；
// 用电池时放手，插回去再抓。附着形态（这台电脑上自己托管的 bridge 工程）与连远端都不碰。
// 与「有轮在跑才保活」（applyAgentIndicators 的 powerBlockerId、服务端 runtime/keep-awake.mjs）各管各的。
// 第二批 S1-15（不登录也运行）的服务端由计划任务托管、壳只沿用：那时要拦睡眠得放进服务端自己（runtime/keep-awake.mjs 扩生效条件）。
const keepOnlineEnabled = () => clientConfig().localServer?.keepOnline !== false;   // 默认开
let keepOnlineCtl = null;
let keepOnlineTimer = null;
function onBatteryPower() {
  try { return powerMonitor.isOnBatteryPower(); } catch { return null; }
}
function applyKeepOnline(why = '') {
  if (!app.isReady()) return false;
  if (!keepOnlineCtl) {
    keepOnlineCtl = keepOnline.createKeepOnline({
      start: () => powerSaveBlocker.start('prevent-app-suspension'),
      stop: (id) => powerSaveBlocker.stop(id),
      log,
    });
  }
  const managed = serverSpec().kind === 'managed';
  return keepOnlineCtl.apply(keepOnline.keepOnlineWanted({
    enabled: keepOnlineEnabled(),
    managed,
    serverUp: !isQuitting && (Boolean(bridgeProc) || adoptedRuntime || serverRestarting),
    onBattery: managed ? onBatteryPower() : null,
  }), why);
}
// 状态变化常常一串连着来（停旧实例 → 拉新实例 → 就绪）：攒 1 秒再落定，别抓了放、放了抓。模块加载期间（app 还没就绪）不动。
function scheduleKeepOnline(why = '') {
  if (!app.isReady()) return;
  if (keepOnlineTimer) clearTimeout(keepOnlineTimer);
  keepOnlineTimer = setTimeout(() => { keepOnlineTimer = null; applyKeepOnline(why); }, 1000);
  keepOnlineTimer.unref?.();
}
function setKeepOnline(enabled) {
  const ok = Boolean(updateConfigFile(CONFIG_PATH, {}, (cfg) => ({
    ...cfg,
    localServer: { ...(cfg.localServer || {}), keepOnline: !!enabled },
  }), '[keep-online] 写开关失败'));
  applyKeepOnline(enabled ? '开关打开' : '开关关掉');
  refreshTray();
  return ok;
}

// 电源计划里「插电闲置多久睡眠」（powercfg 只读查询，一分钟内复用；变了重画托盘那行小字）
const sleepPlan = keepOnline.createSleepPlanReader({ onChange: () => refreshTray() });
// 设置页「插电时保持在线」那一行要的数（文案在网页那边按语言写）
async function keepOnlinePublicState() {
  const plan = await sleepPlan.load();
  return {
    keepOnline: keepOnlineEnabled(),
    keepOnlineHolding: Boolean(keepOnlineCtl?.holding()),
    onBattery: onBatteryPower() === true,
    acSleepMin: keepOnline.toMinutes(plan.ac),
    dcSleepMin: keepOnline.toMinutes(plan.dc),
  };
}

// ── 开机自启（S1-3：选了本机服务端就默认开机自启；Run 键与安装器的启动文件夹快捷方式两条路，见 autostart.cjs）──
const autostart = macLoginItem.createAutostart({ app, dialog, shell, log }) || autostartLib.createAutostart({
  app, shell, execPath: process.execPath, clientHome: CLIENT_HOME,
  appData: process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
});
// 本机服务端第一次设置好（向导 server:init，之前没初始化过）：默认打开开机自启，只替用户决定一次（localServer.autostartDefaulted）——
// 之后在设置里关掉不会被再打开；全新安装时在任务页上明确取消了「开机自动启动」的、之前在 App 里亲手关过的也尊重。
// 向导用：第一次设置好时会不会默认打开（与下面同一个判定，只读不写）
function autostartWouldDefault() {
  try {
    const decision = autostartLib.defaultDecision({
      defaulted: Boolean(clientConfig().localServer?.autostartDefaulted),
      packaged: app.isPackaged,
      installer: autostartLib.readInstallerChoice(CLIENT_HOME),
      appOff: autostart.turnedOffInApp(),
      enabled: autostart.state().enabled,
    });
    return decision === 'enable' || Boolean(autostart.state().enabled);
  } catch { return false; }
}
function defaultManagedAutostart() {
  try {
    const decision = autostartLib.defaultDecision({
      defaulted: Boolean(clientConfig().localServer?.autostartDefaulted),
      packaged: app.isPackaged,
      installer: autostartLib.readInstallerChoice(CLIENT_HOME),
      appOff: autostart.turnedOffInApp(),
      enabled: autostart.state().enabled,
    });
    if (decision === 'unsupported' || decision === 'defaulted') return;
    if (decision === 'enable') autostart.set(true);
    const why = {
      enable: '默认打开开机自启（设置 › 通用里可关）',
      declined: '安装时取消了开机自动启动，不替用户打开',
      'off-in-app': '之前在设置里关过开机自启，不替用户打开',
    }[decision] || '开机自启本来就开着';
    log(`[autostart] 本机服务端已设置：${why}`);
  } catch (error) { log('[autostart] 默认打开开机自启失败：' + error.message); }
  updateConfigFile(CONFIG_PATH, {}, (cfg) => ({
    ...cfg,
    localServer: { ...(cfg.localServer || {}), autostartDefaulted: true },
  }), '[autostart] 写标记失败');
}

function explainContainer() {
  dialog.showMessageBox({
    type: 'warning',
    title: t('客户端正运行于其他应用的沙箱中'),
    message: t('此客户端由「{pkg}」启动，正运行于其 MSIX 沙箱中', { pkg: containerPackage }),
    detail: t('沙箱将新保存的配置（例如服务器、设备令牌、语言）重定向到其自有目录，下次从「开始」菜单打开客户端时将无法读取。请退出后从「开始」菜单或桌面快捷方式重新打开客户端。'),
    buttons: [t('知道了')],
    noLink: true,
  }).catch(() => {});
}

// ── MSIX 沙箱自检（T9）──
// Claude 桌面版等 MSIX 应用里的 agent 直接拉起客户端时，客户端也跑在那个包的容器里：在 AppData\Local 下
// 新建的文件（客户端都是 tmp+rename 原子写配置）被重定向进 %LOCALAPPDATA%\Packages\<包>\LocalCache\Local\，
// 追加写已有文件却落在真实位置——于是 desktop.log 是真的、client.json / device.json 是影子，排障时也会读错。
// 启动时原子写一个探针，看它是不是出现在某个包的 LocalCache 里。
let containerPackage = '';
async function detectContainerRedirect() {
  if (process.platform !== 'win32') return;
  const local = process.env.LOCALAPPDATA || '';
  if (!local || !isInside(local, CLIENT_HOME)) return;   // 便携版 / 自定义数据目录不在 AppData 下，不受重定向影响
  const name = `.ctx-probe-${process.pid}`;
  const probe = path.join(CLIENT_HOME, 'config', name);
  try {
    await fsp.mkdir(path.dirname(probe), { recursive: true });
    await fsp.writeFile(probe + '.tmp', String(Date.now()));
    await fsp.rename(probe + '.tmp', probe);
    const relHome = path.relative(local, CLIENT_HOME);
    const pkgs = path.join(local, 'Packages');
    for (const ent of await fsp.readdir(pkgs, { withFileTypes: true }).catch(() => [])) {
      if (!ent.isDirectory()) continue;
      const shadow = path.join(pkgs, ent.name, 'LocalCache', 'Local', relHome, 'config', name);
      if (await fsp.access(shadow).then(() => true, () => false)) { containerPackage = ent.name; break; }
    }
    if (containerPackage) {
      log(`[env] 客户端运行在 MSIX 容器（${containerPackage}）里：新写的配置会落进影子副本，请从开始菜单重新打开`);
      refreshTray();
    }
  } catch (error) {
    log('[env] 沙箱自检失败：' + error.message);
  } finally {
    await fsp.rm(probe, { force: true }).catch(() => {});
    await fsp.rm(probe + '.tmp', { force: true }).catch(() => {});
  }
}

// 打开「连接服务器」页（换地址 / 选本机服务端）。主窗口原地切过去；连上后 startBridge 会切回主页。
function showConnectPage() {
  if (!win || win.isDestroyed()) return;
  win.loadFile(path.join(__dirname, 'server-setup.html'), { query: { lang: i18n.getLang() } }).catch(() => {});
  win.show();
  win.focus();
}

// 本机服务端的「重新配置…」（主窗口原地切到设置向导的编辑形态：预填、令牌保留，点「取消」回主页）
// 与「访问信息…」（单独一扇小窗：令牌、地址、公网访问，不打断主窗口）。托盘、设置页、启动页都走这里。
function openServerSetup(mode) {
  if (serverSpec().kind !== 'managed') return { ok: false, error: t('此电脑未配置本机服务端') };
  const initialized = isServerInitialized();
  if (mode !== 'access' || !initialized) {
    if (!win || win.isDestroyed()) return { ok: false };
    win.loadFile(path.join(__dirname, 'server-setup.html'), { query: { lang: i18n.getLang(), ...(initialized ? { mode: 'edit' } : {}) } }).catch(() => {});
    win.show();
    win.focus();
    return { ok: true };
  }
  if (setupWin && !setupWin.isDestroyed()) { setupWin.show(); setupWin.focus(); return { ok: true }; }
  const appIcon = appIconPath();
  setupWin = new BrowserWindow({
    width: 600,
    height: 780,
    minWidth: 480,
    minHeight: 520,
    show: false,
    title: t('本机服务端 · 访问信息'),
    ...(fs.existsSync(appIcon) ? { icon: appIcon } : {}),
    backgroundColor: themeBg(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  setupWin.removeMenu();
  setupWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // 这扇窗只放本包自带的这一页
  setupWin.webContents.on('will-navigate', (event, url) => { if (!/^file:/i.test(url) || !trustedPageUrl(url)) event.preventDefault(); });
  setupWin.once('ready-to-show', () => { setupWin?.show(); setupWin?.focus(); });
  setupWin.on('closed', () => { setupWin = null; });
  setupWin.loadFile(path.join(__dirname, 'server-setup.html'), { query: { lang: i18n.getLang(), mode: 'access' } }).catch(() => {});
  return { ok: true };
}

// 向导第三步「接入 Claude」：填的凭据真能用吗（S1/走查「只收订阅令牌」）。
//   API Key  —— 经 Chromium 网络栈列一次模型（不花钱）；
//   订阅令牌 —— 不在这里联网验证（开源路线 2.3：不拿订阅令牌、以 Claude Code 身份直连接口）。页面已按格式（sk-ant-oat01- 开头）
//               挡掉明显填错的；真能不能用，第一次对话时由 Claude Code 自己说了算，不行会有错误卡片指到号池里换令牌。
// 只有 401 算「凭据不对」、拦住不让存。**403 不算**：Anthropic 按出口 IP 拒绝时回的就是 403「Request not allowed」，跟凭据好坏无关
// （bridge 的 runtime/status.mjs 也把它排在鉴权判断前面，2026-07-21 踩过）——判 unknown，先存下、提醒检查代理。
// 回 { verdict: 'valid' | 'invalid' | 'unknown' | 'unchecked', error }；网络不通验证不了也算 unknown；unchecked = 没验（订阅令牌），照常往下走。

// 本机常见的混合代理端口（与 bridge 的 runtime/net-proxy.mjs 同一份列表）。开着 Clash 却没开「系统代理」时，壳的 net.fetch
// 是裸连出去的（服务端起来后会自己探这些端口，壳不会）：这时经第一个开着的端口去问，结论才和服务端将来看到的一致。
const LOCAL_PROXY_PORTS = [7897, 7890, 7891, 10809, 1080, 8889];
function localPortOpen(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const sock = require('node:net').connect({ host: '127.0.0.1', port });
    const done = (ok) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}
async function claudeCheckFetcher() {
  const { net } = require('electron');
  try {
    const sys = String(await session.defaultSession.resolveProxy('https://api.anthropic.com/') || '').trim();
    if (/^DIRECT$/i.test(sys)) {
      for (const port of LOCAL_PROXY_PORTS) {
        if (!(await localPortOpen(port))) continue;
        const ses = session.fromPartition('bridge-claude-check');   // 不带 persist: 前缀 = 内存分区，代理设置不落盘
        await ses.setProxy({ proxyRules: 'http://127.0.0.1:' + port, proxyBypassRules: '<local>' });
        return { fetch: (url, init) => ses.fetch(url, init), via: '127.0.0.1:' + port };
      }
    }
  } catch (error) { log('[server-setup] 探测本机代理失败（直接连）：' + error.message); }
  return { fetch: (url, init) => net.fetch(url, init), via: '' };
}
// 更新下载走哪个代理（update-download.cjs 的 deps.proxyFor）：它用 Node 的 fetch / https.request，不看系统代理，
// 直连 GitHub 不稳时下到一半就 ETIMEDOUT（11-14 实测）。本机 / 局域网的中继不走代理；
// 系统代理是 HTTP（PROXY h:p）就用它，DIRECT 再探本机常见代理端口（同 claudeCheckFetcher）。SOCKS / HTTPS 代理不认，照旧直连。
// 代理不通时下载器会自己退回直连一次。
async function updateProxyFor(url) {
  let host = '';
  try { host = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase(); } catch { return ''; }
  if (host === 'localhost' || host.endsWith('.local') || host === '::1'
    || /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) || (host.includes(':') && /^f[cd]/.test(host))) return '';
  try {
    const sys = String(await session.defaultSession.resolveProxy(url) || '').trim();
    const first = sys.split(';')[0].trim();
    if (/^PROXY\s+\S+$/i.test(first)) return first;
    if (!/^DIRECT$/i.test(first)) return '';
    for (const port of LOCAL_PROXY_PORTS) {
      if (await localPortOpen(port)) return 'http://127.0.0.1:' + port;
    }
  } catch (error) { log('[update] 探测代理失败（直连）：' + error.message); }
  return '';
}
async function checkClaudeCredential(payload = {}) {
  const value = String(payload.value || '').trim();
  if (!value) return { ok: false, verdict: 'invalid', error: t('请先填写订阅令牌或 API Key') };
  const apiKey = payload.kind === 'apiKey';
  if (!apiKey) return { ok: true, verdict: 'unchecked' };   // 订阅令牌不联网验证（见上）
  const { fetch: doFetch, via } = await claudeCheckFetcher();
  try {
    const res = await doFetch('https://api.anthropic.com/v1/models?limit=1', {
      headers: { 'x-api-key': value, 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(12000),
    });
    if (res.ok) { res.body?.cancel?.().catch?.(() => {}); return { ok: true, verdict: 'valid' }; }
    const body = await res.text().catch(() => '');
    if (res.status === 401) return { ok: false, verdict: 'invalid', error: t('Anthropic 拒绝了此 API Key（HTTP 401）。请检查是否完整复制，以及该 Key 是否已删除。') };
    if (res.status === 403) {
      log(`[server-setup] 验证 Claude 凭据回 403${via ? '（经本机代理 ' + via + '）' : '（直连 / 系统代理）'}：${body.slice(0, 200).replace(/\s+/g, ' ')}`);
      const region = /request not allowed/i.test(body);
      const error = region
        ? (via ? t('Anthropic 拒绝了本机代理 {proxy} 的出口 IP（HTTP 403 Request not allowed），与凭据无关，请更换代理节点', { proxy: via })
          : t('Anthropic 拒绝了此电脑的出口 IP（HTTP 403 Request not allowed），与凭据无关，请求可能未经过代理'))
        : t('Anthropic 返回 HTTP 403：可能是出口 IP 被拒绝（请检查代理），或此凭据权限不足');
      return { ok: true, verdict: 'unknown', error };
    }
    return { ok: true, verdict: 'unknown', error: t('Anthropic 返回 HTTP {status}', { status: res.status }) };
  } catch (error) {
    return { ok: true, verdict: 'unknown', error: String(error?.name === 'TimeoutError' ? t('连接超时') : (error?.message || error)) };
  }
}

// 公网访问（服务端 runtime/public-access.mjs，接口 /api/admin/public-access）：向导与「访问信息」小窗经这里调——
// 壳用本机服务端的管理员令牌走回环，令牌不进页面，页面也不用跨源请求 127.0.0.1。op：get / set（body = {mode,token?,url?}）/ restart。
async function localPublicAccess(op, body = {}) {
  if (serverSpec().kind !== 'managed' || !isServerInitialized()) throw new Error(t('本机服务端尚未配置'));
  const token = String(serverConfig().token || '');
  const route = op === 'restart' ? '/api/admin/public-access/restart' : '/api/admin/public-access';
  const method = op === 'get' ? 'GET' : 'POST';
  let res;
  try {
    res = await fetch(bridgeUrl().replace(/\/$/, '') + route, {
      method,
      cache: 'no-store',
      headers: { Authorization: 'Bearer ' + token, ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
      body: method === 'POST' ? JSON.stringify(op === 'set' ? body : {}) : undefined,
      // 命名隧道切换要等新隧道连上 Cloudflare（服务端最多等一分半）
      signal: AbortSignal.timeout(method === 'GET' ? 8000 : 130000),
    });
  } catch (error) {
    throw new Error(t('无法连接本机服务端：{reason}', { reason: String(error?.message || error) }));
  }
  if (res.status === 404) throw new Error(t('此版本的服务端尚不支持在此设置公网访问'));
  const data = await res.json().catch(() => null);
  if (!data) throw new Error(t('本机服务端返回 {status}', { status: res.status }));
  return data;   // 400 / 409 时带 error（服务端原样的中文，页面经 tr() 翻）
}

// 扫码配对（开源路线 S1-2）：完成页 / 托盘「访问信息」出示「手机扫码连接」的二维码。码由本机服务端出（routes/pair.mjs），
// 壳带访问令牌去要——页面拿不到令牌；config.json 只存了令牌哈希时退用主机密钥（remotePcSecret，服务端只在回环直连时认它）。
// op：new 领票（回二维码 SVG、8 位配对码、码里的地址）/ wait 长轮询等手机连上 / cancel 作废没用的票 / revoke 收回刚发出去的会话。
// 老服务端没有这个接口：new 回 { unsupported:true }，页面整组不显示。
// 向导「分页」一步：装扩展、登各家账号（server:api）。页面只报操作名与参数，路径与字段由 server-api.cjs 的白名单定；
// 壳带本机服务端的管理员令牌走回环，令牌不进页面。回服务端的原样回包（出错时带 error，页面经 tr() 翻）。
async function localServerApi(op, payload = {}) {
  if (serverSpec().kind !== 'managed' || !isServerInitialized()) throw new Error(t('本机服务端尚未配置'));
  const req = serverApi.buildServerApiRequest(String(op || ''), payload);
  const token = String(serverConfig().token || '');
  let res;
  try {
    res = await fetch(bridgeUrl().replace(/\/$/, '') + req.path, {
      method: req.method,
      cache: 'no-store',
      headers: { Authorization: 'Bearer ' + token, ...(req.method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
      body: req.method === 'POST' ? JSON.stringify(req.body || {}) : undefined,
      // 识别一家模型服务要去对方那里列模型、导入媒体服务要逐个探：给足时间
      signal: AbortSignal.timeout(req.method === 'GET' ? 12000 : 90000),
    });
  } catch (error) {
    throw new Error(t('无法连接本机服务端：{reason}', { reason: String(error?.message || error) }));
  }
  const data = await res.json().catch(() => null);
  if (!data) throw new Error(t('本机服务端返回 {status}', { status: res.status }));
  if (!res.ok && !data.error) data.error = t('本机服务端返回 {status}', { status: res.status });
  return data;
}

async function localPairConnect(op, payload = {}) {
  if (serverSpec().kind !== 'managed' || !isServerInitialized()) throw new Error(t('本机服务端尚未配置'));
  const cfg = serverConfig();
  const auth = String(cfg.token || cfg.remotePcSecret || '');
  const routes = { new: '/api/pair/connect', wait: '/api/pair/connect/wait', cancel: '/api/pair/connect/cancel', revoke: '/api/pair/connect/revoke' };
  const route = routes[op];
  if (!route) throw new Error('bad op');
  const id = String(payload?.id || '').slice(0, 64);
  const body = op === 'new' ? { via: 'desktop' } : op === 'wait' ? { id, status: String(payload?.status || 'pending').slice(0, 20) } : { id };
  let res;
  try {
    res = await fetch(bridgeUrl().replace(/\/$/, '') + route, {
      method: 'POST',
      cache: 'no-store',
      headers: { Authorization: 'Bearer ' + auth, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(op === 'wait' ? 30000 : 8000),   // 服务端长轮询最多挂 20 秒
    });
  } catch (error) {
    if (op === 'wait' || op === 'cancel') return { status: 'pending', retry: true };
    throw new Error(t('无法连接本机服务端：{reason}', { reason: String(error?.message || error) }));
  }
  if (res.status === 404 && op === 'new') return { unsupported: true };
  const data = await res.json().catch(() => null);
  if (!data) throw new Error(t('本机服务端返回 {status}', { status: res.status }));
  return data;   // 出错时带 error（服务端原样的中文，页面经 tr() 翻）
}

// 附着形态的管理动作：spawn powershell 跑 attachRoot\admin.ps1（windowsHide，用户看不到
// 任何终端），stdout 收下来给服务控制台解析。-Root/-PhonePort 显式传：admin.ps1 的默认值
// 是写死的那台主机，别人的 attachRoot 靠默认值会管错工程。
const adminScriptPath = () => (isAttach() ? path.join(attachRoot(), 'admin.ps1') : '');
const hasAdminScript = () => { const p = adminScriptPath(); return Boolean(p && fs.existsSync(p)); };

// admin.ps1 status 每次都要起一个 powershell（几百毫秒到一两秒）：控制台 4 秒一拍、网页设置页 15 秒一拍、掉线时健康广播
// 每 5 秒还会再触发一次。同时到的合并成一次（单飞），结果按场合记一段时间：
//   · 平时 30 秒（网页设置页的轮询、健康广播）；失败只记 5 秒；
//   · 服务控制台开着且看得见：8 秒——人正盯着 PID，看门狗悄悄把服务拉起来（健康巡检还没判掉线）不该旧 PID 挂半分钟；
//   · 管理动作刚做完的 15 秒稳定窗口：3 秒——admin.ps1 的 start-* / restart-* 经 explorer 异步拉起，它退出时新进程多半
//     还没监听，这时查到的「未运行」不能记半分钟（托盘「重启 bridge 服务」、异步起来的隧道 / 看门狗都靠它）。
// 任何管理动作前后、服务掉线 / 恢复时作废，控制台的「刷新」按钮要现查（fresh）（FR3 壳侧）。
// 命中缓存时结果带上查询时刻 at，serverProcessStatus 据此把运行时长往后推（控制台的「运行 N 秒」不会停住再一下跳 30 秒）。
const ADMIN_STATUS_TTL_MS = 30_000;
const ADMIN_STATUS_CONSOLE_TTL_MS = 8_000;
const ADMIN_STATUS_SETTLE_TTL_MS = 3_000;
const ADMIN_STATUS_SETTLE_MS = 15_000;
const ADMIN_STATUS_FAIL_TTL_MS = 5_000;
let adminStatusMemo = null;     // { at, value }（value 里也带 at）
let adminStatusFlight = null;
let adminStatusGen = 0;         // 作废时 +1：作废前就出发的那次查询结果不再记
let adminSettleUntil = 0;       // 管理动作结束后的稳定窗口截止时刻
function forgetAdminStatus({ settle = false } = {}) {
  adminStatusGen += 1;
  adminStatusMemo = null;
  adminStatusFlight = null;
  if (settle) adminSettleUntil = Date.now() + ADMIN_STATUS_SETTLE_MS;
}
function adminStatusTtl(memo) {
  if (!memo.value?.ok) return ADMIN_STATUS_FAIL_TTL_MS;
  // 稳定窗口里查到的那份（可能正是「还没起来」）：窗口过了也只算 3 秒，过窗后的第一次现查
  if (memo.at < adminSettleUntil) return ADMIN_STATUS_SETTLE_TTL_MS;
  const watched = consoleWin && !consoleWin.isDestroyed() && consoleWin.isVisible() && !consoleWin.isMinimized();
  return watched ? ADMIN_STATUS_CONSOLE_TTL_MS : ADMIN_STATUS_TTL_MS;
}
function queryAdminStatusFastOrPs() {
  if (isAttach() && process.platform === 'win32') {
    const port = Number(process.env.BRIDGE_SERVER_PORT || serverConfig().port || 8787);
    const fast = queryFastAdminStatus({ root: attachRoot(), phonePort: port });
    if (fast && fast.ok) return Promise.resolve(fast);
  }
  return runAdmin('status');
}

function adminStatus({ fresh = false } = {}) {
  // 时长按读的这一刻算（不是记下时定死）：控制台打开、稳定窗口开始，已记的那份当场变短
  if (!fresh && adminStatusMemo && Date.now() - adminStatusMemo.at < adminStatusTtl(adminStatusMemo)) return Promise.resolve(adminStatusMemo.value);
  if (adminStatusFlight) return adminStatusFlight;
  const gen = adminStatusGen;
  const flight = queryAdminStatusFastOrPs().then((raw) => {
    const at = Date.now();
    const value = { ...raw, at };
    if (gen === adminStatusGen) adminStatusMemo = { at, value };
    return value;
  }).finally(() => { if (adminStatusFlight === flight) adminStatusFlight = null; });
  adminStatusFlight = flight;
  return flight;
}

function runAdmin(action) {
  // 管理动作（启停、重启、装卸自启、重启隧道）前后都作废状态缓存：动作期间到的查询现查，动作完的第一次也现查
  const mutating = action !== 'status';
  if (mutating) forgetAdminStatus();
  return new Promise((resolve) => {
    const script = adminScriptPath();
    if (!script || !fs.existsSync(script)) return resolve({ ok: false, out: '', error: t('本机未找到 admin.ps1') });
    const port = Number(process.env.BRIDGE_SERVER_PORT || serverConfig().port || 8787);
    const ps = spawn('powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
        '-Action', action, '-Root', attachRoot(), '-PhonePort', String(port)],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    ps.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
    ps.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
    ps.on('exit', (code) => {
      if (mutating) forgetAdminStatus({ settle: true });
      // status 每隔几秒就跑一次，成功的那些不写日志，否则 desktop.log 全是它。
      if (code !== 0 || action !== 'status') log('[attach] admin ' + action + ' exit=' + code);
      // admin.ps1 出错时会把 {"ok":false,"error":"..."} 打到 stdout 再退 1——那句才是
      // 人能看懂的原因（"Missing launcher: …\task-server.vbs"），比「退出码 1」有用得多。
      let error = '';
      if (code !== 0) {
        const parsed = serverProcess.parseAdminStatus(out);
        error = (!parsed.ok && parsed.error && !parsed.malformed ? parsed.error : '')
          || err.trim().slice(0, 300) || t('admin.ps1 退出码 {code}', { code: String(code) });
      }
      resolve({ ok: code === 0, out, error });
    });
    ps.on('error', (error) => {
      if (mutating) forgetAdminStatus({ settle: true });
      log('[attach] admin ' + action + ' 失败：' + error.message);
      resolve({ ok: false, out: '', error: error.message });
    });
  });
}

async function restartHostBridge() {
  setRuntime('starting', t('正在重启本机 Bridge 服务…'));
  await runAdmin('restart-server');
  const ok = await waitForBridge(45000);
  if (!ok) { setRuntime('error', t('Bridge 服务重启失败，请查看 admin.ps1 与服务日志')); return; }
  // 服务真应答了：重启间隙里查到并记下的「未运行」/ 旧 PID 作废，开着的控制台随健康广播现查一次
  // （重启往往不到 10 秒，健康巡检判不出掉线，onBridgeBack 不会被别处调到）。下面马上整页 reload，不用它再拉。
  onBridgeBack({ reload: false });
  setRuntime('ready', t('本机 Bridge 服务已就绪'));
  if (win && !win.isDestroyed()) win.webContents.reload();
}

// ───────────────────────── 服务控制台（壳原生，零 HTTP 依赖） ─────────────────────────
//
// 网页版的服务端控制台整页都靠 bridge 的 /api/admin/*：服务一停，连入口探针都过不去，
// 「在控制台里停了服务就再也起不回来」。所以壳自带一份：自己的窗口、自己的 IPC、
// 直接调 admin.ps1（附着形态）或自己的 spawn/kill（自带运行时），服务死透也照常能用。

const CONSOLE_WIDTH = 720;
const CONSOLE_HEIGHT = 760;
const HEALTH_POLL_MS = 5000;
// 掉线多久才认定「不是在重启，是真没了」：agent 重启服务端（restart-server）实测约 36 秒，以前 8 秒宽限
// 次次都把控制台弹出来抢焦点（T7）。
const HEALTH_DOWN_GRACE_MS = 45_000;
const HEALTH_FAILS_TO_DOWN = 2;      // 连续两拍没应答才算掉线：一拍超时可能只是服务端或壳自己短暂卡顿

let consoleWin = null;
let healthTimer = null;
let healthProbing = false;
let healthFails = 0;
let healthFirstFailAt = 0;
let bridgeDownSince = 0;
let consoleAutoShown = false;
let explicitStopAt = 0;   // 用户刚在控制台按了「停止」：这次掉线是他要的，别自动弹窗

// 服务掉线时自动打开控制台（默认开）。存壳自己的 client.json，与通知开关同一处。
const autoConsoleEnabled = () => clientConfig().console?.autoOpen !== false;
// 掉线 / 起不来时自动弹出服务控制台：瘦客户端连的是别处的服务端，控制台里的启动 / 停止 / 重启对它没有意义，由启动页与托盘面板给重试和换服务器
const autoConsolePopup = () => autoConsoleEnabled() && !platformLayout.thinClientOnly();
function setAutoConsole(enabled) {
  const updated = updateConfigFile(CONFIG_PATH, {}, (cfg) => ({
    ...cfg,
    console: { ...(cfg.console || {}), autoOpen: !!enabled },
  }), '[console] 写自动打开开关失败');
  return Boolean(updated);
}

/** 只判「这个端口上的 bridge 现在应答不应答」——服务是否真能用的唯一判据。
 *  打 /healthz（几十字节）而不是首页（12KB 的 index.html，每 5 秒一次）；远端经隧道给足超时。 */
async function probeBridge(timeoutMs = 1500) {
  const origin = serverOrigin();
  if (!origin) return false;
  try {
    const wait = serverSpec().local ? timeoutMs : Math.max(timeoutMs, 6000);
    const response = await probeFetch(origin + '/healthz', { cache: 'no-store', signal: AbortSignal.timeout(wait) });
    return response.ok || response.status === 401;
  } catch { return false; }
}

// 探活（/healthz，几十字节）每次现做；admin.ps1 的进程状态走上面的单飞 + 缓存。fresh = 控制台「刷新」按钮，现查一次。
async function serverProcessStatus({ fresh = false } = {}) {
  const scriptAvailable = hasAdminScript();
  const [reachable, adminRaw] = await Promise.all([
    probeBridge(),
    scriptAvailable ? adminStatus({ fresh }) : Promise.resolve(null),
  ]);
  // 命中缓存的那份是 at 时刻的快照：在跑的进程运行时长补上这段时间
  const admin = adminRaw && adminRaw.out
    ? serverProcess.ageAdminStatus(serverProcess.parseAdminStatus(adminRaw.out), adminRaw.at ? (Date.now() - adminRaw.at) / 1000 : 0)
    : null;
  const port = Number(process.env.BRIDGE_SERVER_PORT || (isServerRole() ? serverConfig().port : clientConfig().ports?.bridge) || 8787);
  return serverProcess.mergeStatus({
    mode: isAttach() ? 'attach' : 'own',
    scriptAvailable,
    reachable,
    url: bridgeUrl(),
    port,
    admin,
    runtime: runtimeState,
    adminError: adminRaw && !adminRaw.ok ? adminRaw.error : '',
    paths: {
      root: isAttach() ? attachRoot() : path.join(CLIENT_HOME, 'data'),
      logFile: LOG_FILE,
      serverLog: isAttach() ? path.join(attachRoot(), 'server.out.log') : '',
      adminScript: adminScriptPath(),
    },
  });
}

/**
 * 执行一个服务动作。三条路径：
 *   ① admin.ps1 在位（附着生产工程）→ 与手工维护、与网页控制台同一只手；
 *   ② 壳自带运行时 → 壳自己的 spawn/kill（launchOwnRuntime / stopBridge）；
 *   ③ 附着但没有 admin.ps1 → 只能代拉一次 task-server.vbs，停/重启明确报「做不到」。
 */
async function serverProcessAction(payload = {}) {
  const target = String(payload.target || '');
  const op = String(payload.op || '');
  const caps = serverProcess.capabilitiesFor(isAttach() ? 'attach' : 'own', hasAdminScript());
  if (!(caps[target] || []).includes(op)) return { ok: false, error: t('本机不支持此操作') };
  if (target === 'server' && op === 'stop') explicitStopAt = Date.now();
  log(`[console] ${target}:${op}`);

  if (hasAdminScript()) {
    const action = serverProcess.adminAction(target, op);
    if (!action) return { ok: false, error: t('未知操作') };
    const result = await runAdmin(action);
    if (!result.ok) return { ok: false, error: result.error || t('admin.ps1 执行失败') };
    // start/restart 要等服务真的应答再回报成功，否则用户看到「完成」却打不开页面。
    if (target === 'server' && op !== 'stop') {
      const up = await waitForBridge(45000);
      if (!up) return { ok: false, error: t('Bridge 服务已启动，但未在 {url} 响应，请查看 server.err.log', { url: bridgeUrl() }) };
      onBridgeBack();
    }
    if (target === 'server' && op === 'stop') await waitForBridgeGone();
    return { ok: true };
  }

  if (!isAttach()) {
    if (op === 'stop') { const port = await stopOwnRuntime(); if (port) await waitForBridgeGone(8000, port); return { ok: true }; }
    const up = await startBridge();
    return up ? { ok: true } : { ok: false, error: runtimeState.message || t('本地运行时启动失败') };
  }

  // 附着但脚本缺失：只剩「代拉一次 task-server.vbs」。
  const vbs = path.join(attachRoot(), 'task-server.vbs');
  if (!fs.existsSync(vbs)) return { ok: false, error: t('未找到 {path}', { path: vbs }) };
  try { spawn('wscript.exe', [vbs], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); }
  catch (error) { return { ok: false, error: error.message }; }
  const up = await waitForBridge(45000);
  if (up) onBridgeBack();
  return up ? { ok: true } : { ok: false, error: t('服务启动后 45 秒内未响应') };
}

/** 日志尾巴：控制台里直接看，不用去翻文件夹。只读最后 N KB，别把 8MB 日志全塞进 IPC。 */
function tailFile(file, maxBytes = 24 * 1024, maxLines = 200) {
  try {
    const stat = fs.statSync(file);
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(Math.min(maxBytes, stat.size));
      fs.readSync(fd, buf, 0, buf.length, start);
      const text = buf.toString('utf8');
      // 从中间切进去的第一行多半是半截，丢掉。
      const lines = (start > 0 ? text.slice(text.indexOf('\n') + 1) : text).split(/\r?\n/).filter(Boolean);
      return { ok: true, file, lines: lines.slice(-maxLines) };
    } finally { fs.closeSync(fd); }
  } catch (error) { return { ok: false, file, lines: [], error: error.message }; }
}

function serverProcessLogs() {
  // 第一条（桌面壳自己的日志）读不到也留着占位；label 按当前语言，所以别再拿它当判据。
  const out = [{ label: t('桌面客户端'), ...tailFile(LOG_FILE) }];
  if (isAttach()) {
    out.push({ label: t('Bridge 输出'), ...tailFile(path.join(attachRoot(), 'server.out.log')) });
    out.push({ label: t('Bridge 错误'), ...tailFile(path.join(attachRoot(), 'server.err.log')) });
  }
  return out.filter((entry, index) => entry.ok || index === 0);
}

function ensureConsoleWindow() {
  if (consoleWin && !consoleWin.isDestroyed()) return consoleWin;
  consoleWin = new BrowserWindow({
    width: CONSOLE_WIDTH,
    height: CONSOLE_HEIGHT,
    minWidth: 560,
    minHeight: 520,
    show: false,
    title: t('Bridge 服务控制台'),
    backgroundColor: themeBg(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: ['--bridge-console', ...(isAttach() ? ['--bridge-attach'] : [])],
      backgroundThrottling: false,
    },
  });
  consoleWin.removeMenu();
  consoleWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  consoleWin.on('closed', () => { consoleWin = null; });
  consoleWin.loadFile(path.join(__dirname, 'console.html'), { query: { lang: i18n.getLang() } });
  return consoleWin;
}

// inactive：自动弹出（掉线）时不抢焦点——用户可能正在别的程序里打字；另发托盘气泡说明。
function showConsoleWindow(reason = 'user', { inactive = false } = {}) {
  try {
    const w = ensureConsoleWindow();
    if (!w || w.isDestroyed()) return false;
    if (inactive) {
      if (!w.isVisible() || w.isMinimized()) w.showInactive();
    } else {
      if (w.isMinimized()) w.restore();
      w.show();
      w.focus();
    }
    log('[console] 打开（' + reason + (inactive ? '，不抢焦点' : '') + '）');
    return true;
  } catch (error) { log('[console] 打开失败：' + error.message); return false; }
}

// 服务回来了：控制台自动弹窗的记忆清零，主窗如果停在错误页上就拉回真页面（reload=false：调用方马上自己整页加载）。
function onBridgeBack({ reload = true } = {}) {
  bridgeDownSince = 0;
  healthFails = 0;
  healthFirstFailAt = 0;
  consoleAutoShown = false;
  explicitStopAt = 0;
  forgetAdminStatus();   // 进程状态多半变了（admin.ps1 的 status 有 30 秒缓存）
  agentStream?.reset();
  broadcast('server-process:health', { reachable: true, downSince: 0 });
  if (reload) reloadMainIfStranded();
}

// 还没选服务器 / 本机服务端还没设置好（连接页、设置向导）：没有服务可盯。健康巡检照常转但不探（下面 pollHealth 开头），
// 掉线计时清零——否则先连过远端、再改用本机服务端进向导时，巡检一直探默认的 127.0.0.1:8787，45 秒后在后台弹出控制台、
// 托盘标红「服务没有应答」，而人只是在填向导（审查：S3 后半）。长任务轮询也停掉，就绪后 finishBridgeUp 再开。
const nothingToWatch = () => {
  const kind = serverSpec().kind;
  return !kind || (kind === 'managed' && !isServerInitialized());
};
function pauseServerWatch() {
  stopAgentWatch();
  const wasDown = Boolean(bridgeDownSince);
  bridgeDownSince = 0;
  healthFails = 0;
  healthFirstFailAt = 0;
  consoleAutoShown = false;
  if (wasDown) refreshTray();
}

async function pollHealth() {
  if (healthProbing || isQuitting) return;
  if (nothingToWatch()) { if (bridgeDownSince || healthFails) pauseServerWatch(); return; }
  // SSE 事件流最近 12 秒刚收到过服务端字节（含 10s 心跳）且此前未掉线：无需重复发 /healthz 请求
  if (!bridgeDownSince && !healthFails && agentStream?.isConnected() && (Date.now() - agentStream.lastByteAt() < 12_000)) {
    return;
  }
  healthProbing = true;
  try {
    const reachable = await probeBridge();
    if (reachable) {
      healthFails = 0;
      healthFirstFailAt = 0;
      if (bridgeDownSince) { log('[health] bridge 恢复应答'); onBridgeBack(); }
      return;
    }
    if (!healthFails) healthFirstFailAt = Date.now();
    healthFails += 1;
    if (healthFails < HEALTH_FAILS_TO_DOWN) return;
    if (!bridgeDownSince) {
      bridgeDownSince = healthFirstFailAt || Date.now();
      log('[health] bridge 不再应答 ' + bridgeUrl());
      forgetAdminStatus();
    }
    broadcast('server-process:health', { reachable: false, downSince: bridgeDownSince });
    const downMs = Date.now() - bridgeDownSince;
    // 用户自己刚按的「停止」不算意外掉线——他人就在控制台前面，别再糊一个窗口上去。
    // 壳正在自动重启本机服务端（superviseManagedExit）时也不弹：那是预期内的几秒空档。
    const userStopped = explicitStopAt && Date.now() - explicitStopAt < 5 * 60_000;
    if (downMs >= HEALTH_DOWN_GRACE_MS && !consoleAutoShown && !userStopped && !serverRestarting && autoConsolePopup()) {
      consoleAutoShown = true;
      showConsoleWindow('bridge 掉线', { inactive: true });
      try {
        tray?.displayBalloon?.({
          iconType: 'warning',
          title: t('Bridge 服务无响应'),
          content: t('已连续 {s} 秒无法连接服务。服务控制台已在后台打开，可查看日志或重启服务。', { s: Math.round(downMs / 1000) }),
        });
      } catch {}
    }
  } finally { healthProbing = false; }
}

function startHealthWatch() {
  if (healthTimer) return;
  healthTimer = setInterval(pollHealth, HEALTH_POLL_MS);
  healthTimer.unref?.();
}

// ───────────────────────── 长任务体验：通知 / 任务栏指示 / 不休眠 ─────────────────────────
//
// 派个活给 agent 然后去干别的，这件事在桌面上原本不成立：AskUserQuestion 卡住零提示、
// 夜里跑一半被系统睡眠掐断、跑没跑完只能靠盯着窗口里那圈转圈。三样一起补。
//
// 由主进程轮询 bridge 的三个只读探针驱动，而不是让网页自己弹通知——窗口一藏起来渲染
// 进程就被 backgroundThrottling 节流（安卓那边正是为此才做原生前台服务）。

// 轮询节奏（S10）：以前恒 2.5 秒 × 3 个请求 ≈ 72 次/分钟，连 VPS 时全走隧道。
//   · 连远端（VPS）：有活在跑 / 有提问等回答时 4 秒一拍，空闲时 10 秒一拍；
//   · 服务端就在本机（回环，每个请求 ≤1ms）：保持 2.5 秒。「跑完了」通知只认前后两拍的差异（agent-watch.cjs），
//     一轮只要落在两拍之间就看不见——空闲 10 秒时，6 秒答完的一轮约四成没有完成通知，本机没必要付这个代价。
// 根治是改订阅 /api/stream 的 run.start / run.end / question 事件（待做），远端也就没有这个盲区了。
const AGENT_POLL_LOCAL_MS = 2500;
const AGENT_POLL_BUSY_MS = 4000;
const AGENT_POLL_IDLE_MS = 10_000;
// 连上 /api/stream SSE 总线时：Claude / Antigravity / 提问 / 通知均由推送在 60ms 内触发，轮询退居低频对账兜底
const AGENT_POLL_STREAM_BUSY_MS = 15_000;
const AGENT_POLL_STREAM_IDLE_MS = 60_000;
// AppUserModelID（发行渠道身份）：安装包从 version.json 的 appUserModelId 读（build/stage.ps1 -AppUserModelId 写入，
// 安装器快捷方式也用同一项）；没有安装器的开发 / 附着形态与老 staging 用下面的默认值（与 stage.ps1、iss 的兜底一致）。
const APP_USER_MODEL_ID = (() => {
  const v = String(loadJson(VERSION_PATH, {}).appUserModelId || '');
  return /^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/.test(v) ? v : 'io.github.claude-bridge';
})();
// 通知点击激活用的 COM 类（Toast Activator CLSID）：固定一个，与安装器快捷方式上写的同一个
// （installer/bridge-client.iss 的 AppUserModelToastActivatorCLSID）。Electron 42 发第一条通知时会在开始菜单根目录
// 按 exe 的产品名找 <产品名>.lnk，找不到对得上（AUMID / CLSID / 目标 / 起始目录）的就自建一张来登记它，CLSID 没设就随机生成
// （electron shell/browser/notifications/win/windows_toast_activator.cc 的 EnsureShortcut）——「Electron.lnk」就是这么来的。
const TOAST_ACTIVATOR_CLSID = '{4AE85FCE-A5CA-480A-B2F3-B39D2240F538}';

let agentState = EMPTY_AGENT_STATE;
let agentCounts = { runCount: 0, askCount: 0, busy: false };
let agentTimer = null;
let agentPolling = false;
let agentPollQueued = false;
let agentStream = null;
let agentIndicatorKey = '';
// null = 没在保活。不能用 0 当哨兵：powerSaveBlocker.start() 的第一个 id 就是 0，
// 真值判断会把「已启动」看成「没启动」，每一拍都再 start 一次，泄漏 blocker。
let powerBlockerId = null;

const notifyTasksEnabled = () => clientConfig().notify?.tasks !== false;   // 默认开

function setNotifyTasks(enabled) {
  const updated = updateConfigFile(CONFIG_PATH, {}, (cfg) => ({
    ...cfg,
    notify: { ...(cfg.notify || {}), tasks: !!enabled },
  }), '[agent] 写通知开关失败');
  if (!updated) return false;
  refreshTray();
  return true;
}

// 只读 GET 本机 bridge。服务端/附着形态开着 token 鉴权，带上；客户端形态是 NO_AUTH 回环。
async function bridgeGet(pathname, timeoutMs = 3000) {
  const token = isServerRole() ? String(serverConfig().token || '') : '';
  try {
    const response = await fetch(bridgeUrl().replace(/\/$/, '') + pathname, {
      headers: token ? { Authorization: 'Bearer ' + token } : {},
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    return await response.json();
  } catch { return null; }
}

async function pollAgents() {
  if (agentPolling) {
    agentPollQueued = true;
    return;
  }
  agentPolling = true;
  try {
    do {
      agentPollQueued = false;
      const [claude, codex, overview] = await Promise.all([
        bridgeGet('/api/active'),
        bridgeGet('/api/codex/active'),
        bridgeGet('/api/overview'),
      ]);
      // 三路全哑（bridge 没起来 / 重启中 / 令牌换了）：保持上一拍，什么都不判定。
      if (!claude && !codex && !overview) break;
      const step = diffAgentState(agentState, normalizeAgentPolls({ claude, codex, overview }));
      agentState = step.state;
      agentCounts = { runCount: step.runCount, askCount: step.askCount, busy: step.busy };
      applyAgentIndicators();
      for (const event of step.events) announceAgentEvent(event);
    } while (agentPollQueued && agentWatching);
  } finally { agentPolling = false; }
}

function applyAgentIndicators() {
  const { runCount, askCount, busy } = agentCounts;
  // ① 跑活时别让系统睡。prevent-app-suspension 只挡系统挂起，屏幕该黑照黑。
  if (busy && powerBlockerId === null) {
    try { powerBlockerId = powerSaveBlocker.start('prevent-app-suspension'); log('[agent] 长任务保活：开 (id=' + powerBlockerId + ')'); }
    catch (error) { log('[agent] 保活失败：' + error.message); }
  } else if (!busy && powerBlockerId !== null) {
    try { powerSaveBlocker.stop(powerBlockerId); } catch {}
    powerBlockerId = null;
    log('[agent] 长任务保活：关');
  }
  // ② 任务栏角标 + 进度条。状态没变就不动，免得每 2.5s 白重建一次托盘菜单。
  const key = askCount > 0 ? `ask${askCount}` : busy ? `run${Math.min(10, runCount)}` : '';
  if (key === agentIndicatorKey) return;
  agentIndicatorKey = key;
  // macOS：程序坞角标代替任务栏叠加图标与进度条（indicators 回 true = 已处理）
  if (!dock.indicators({ askCount, runCount, busy }) && win && !win.isDestroyed()) {
    try {
      if (!key) win.setOverlayIcon(null, '');
      else if (askCount > 0) win.setOverlayIcon(nativeImage.createFromBuffer(badgeIcon({ kind: 'ask' })), t('{n} 个问题待回复', { n: askCount }));
      else win.setOverlayIcon(nativeImage.createFromBuffer(badgeIcon({ kind: 'run', count: runCount })), t('{n} 个任务进行中', { n: runCount }));
    } catch (error) { log('[agent] 角标失败：' + error.message); }
    try {
      if (askCount > 0) win.setProgressBar(1, { mode: 'paused' });          // 黄条 = 卡在等你
      else if (busy) win.setProgressBar(1, { mode: 'indeterminate' });      // 滚动 = 在跑
      else win.setProgressBar(-1);
    } catch {}
  }
  broadcast('agent:state', agentPublicState());
  refreshTray();
}

const agentPublicState = () => ({ ...agentCounts, notify: notifyTasksEnabled() });

function announceAgentEvent(event) {
  const info = agentNotificationFor(event);
  if (!info) return;
  // 人就在主窗口或任意独立分页窗口前面：界面本身已经把结果摆在那儿了，弹窗只是噪音（与手机端 notify.js 同一条规矩）。
  const mainWatching = !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused();
  const watching = mainWatching || Boolean(pageWinMgr?.anyFocused());
  if (watching) return;
  const flashWin = pageWinMgr?.findForKey(pageKeyForAgentFunc(event.func)) || win;
  if (event.kind === 'ask' && !dock.attention()) { try { flashWin?.flashFrame(true); } catch {} }   // 任务栏闪烁（macOS 是程序坞弹一下）：通知被静音也还有这一路
  if (!notifyTasksEnabled() || !Notification.isSupported()) return;
  try {
    log(`[agent] 通知：${info.title} · ${event.func}/${event.sessionId || '?'}`);
    const notification = new Notification({ title: info.title, body: info.body });
    notification.on('click', () => openAgentSession(event.func, event.sessionId));
    notification.on('failed', (_e, error) => log('[agent] 通知未能显示：' + error));
    notification.show();
  } catch (error) { log('[agent] 通知失败：' + error.message); }
}

// 点通知 → 优先亮出对应分页的独立窗口，其次亮主窗，并让前端跳到那一轮。
function openAgentSession(func, sessionId) {
  const targetKey = pageKeyForAgentFunc(func);
  const pw = pageWinMgr?.findForKey(targetKey);
  const target = (pw && !pw.isDestroyed()) ? pw : (win && !win.isDestroyed() ? win : null);
  if (!target) return;
  try { target.flashFrame(false); } catch {}
  if (target.isMinimized()) target.restore();
  target.show();
  target.focus();
  try { target.webContents.send('agent:open-session', { func: String(func || ''), sessionId: String(sessionId || '') }); } catch {}
}

let agentWatching = false;
function nextAgentPollDelay() {
  const busy = agentCounts.busy || agentCounts.askCount > 0;
  if (agentStream?.isConnected()) {
    return busy ? AGENT_POLL_STREAM_BUSY_MS : AGENT_POLL_STREAM_IDLE_MS;
  }
  return serverSpec().local ? AGENT_POLL_LOCAL_MS : busy ? AGENT_POLL_BUSY_MS : AGENT_POLL_IDLE_MS;
}

function scheduleNextAgentTick() {
  if (!agentWatching) return;
  if (agentTimer) clearTimeout(agentTimer);
  agentTimer = setTimeout(runAgentTick, nextAgentPollDelay());
  agentTimer.unref?.();
}

async function runAgentTick() {
  agentTimer = null;
  if (!agentWatching) return;
  try { await pollAgents(); } catch {}
  scheduleNextAgentTick();
}

function nudgeAgentPoll() {
  if (!agentWatching) return;
  if (agentTimer) { clearTimeout(agentTimer); agentTimer = null; }
  void runAgentTick();
}

function ensureAgentStream() {
  if (agentStream) return agentStream;
  agentStream = createAgentStream({
    getTarget: () => {
      if (nothingToWatch()) return null;
      const origin = bridgeUrl().replace(/\/+$/, '');
      if (!origin) return null;
      const token = isServerRole() ? String(serverConfig().token || '') : '';
      return { origin, token };
    },
    onSignal: () => nudgeAgentPoll(),
    onDisconnect: () => {
      scheduleNextAgentTick();
      if (healthTimer && !isQuitting) pollHealth().catch(() => {});
    },
    log,
  });
  return agentStream;
}

function startAgentWatch() {
  if (agentWatching) return;
  agentWatching = true;
  ensureAgentStream().start();
  void runAgentTick();
}

function stopAgentWatch() {
  agentWatching = false;
  agentPollQueued = false;
  agentStream?.stop();
  if (agentTimer) { clearTimeout(agentTimer); agentTimer = null; }
  if (powerBlockerId !== null) { try { powerSaveBlocker.stop(powerBlockerId); } catch {} powerBlockerId = null; }
}

// Windows 的 toast 只认「开始菜单里带同一 AppUserModelID 的快捷方式」当发送者，
// 没有就静默失败（能从 Notification 的 'failed' 事件看到）。安装包的快捷方式由 iss 带上
// 同一个 ID；附着形态（主机台.vbs 直接起 electron，没有安装器）在这里补一张。
function ensureToastIdentity() {
  try { app.setAppUserModelId(APP_USER_MODEL_ID); } catch {}
  // 固定激活器 CLSID（老 Electron 没有这个 API 就跳过）。Electron 发第一条通知时会去开始菜单根目录找
  // <exe 产品名>.lnk（安装器装的正是那张「Bridge.lnk」；2026-11-21 前叫「Claude Bridge.lnk」），AUMID / CLSID / 目标 / 起始目录都对得上就不再自建。
  try { app.setToastActivatorCLSID?.(TOAST_ACTIVATOR_CLSID); } catch {}
  // 打包形态的快捷方式由安装器带 AppUserModelID（见 installer/bridge-client.iss），
  // 这里只管没有安装器的附着形态（主机台.vbs 直接起 electron）。
  // 烟雾测试（隔离数据目录跑一个临时壳）不碰用户真实的开始菜单。
  if (process.platform !== 'win32' || SMOKE_MODE) return;
  if (app.isPackaged) {
    // 修快捷方式只是锦上添花；取不到「桌面」等特殊目录时抛错会中断整个 whenReady 链、窗口出不来。
    try { repairPackagedShortcuts(); } catch (error) { log('[shortcuts] 自检跳过：' + error.message); }
    return;
  }
  // i18n-ignore：快捷方式文件名是 Windows toast 认发送者的磁盘身份，不随界面语言变（翻了会多出一张快捷方式）。
  const name = isAttach() ? 'Bridge 主机' : isServerRole() ? 'Bridge 服务端' : 'bridge-client';
  const link = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${name}.lnk`);
  try {
    if (fs.existsSync(link)) {
      const current = shell.readShortcutLink(link);
      if (current.appUserModelId === APP_USER_MODEL_ID) return;
      shell.writeShortcutLink(link, 'update', { ...current, appUserModelId: APP_USER_MODEL_ID });
      log('[agent] 已给现有快捷方式补 AppUserModelID：' + link);
      return;
    }
    fs.mkdirSync(path.dirname(link), { recursive: true });
    const icon = appIconPath();
    shell.writeShortcutLink(link, 'create', {
      target: process.execPath,
      args: app.isPackaged ? '' : `"${app.getAppPath()}"`,
      appUserModelId: APP_USER_MODEL_ID,
      description: name,
      ...(fs.existsSync(icon) ? { icon, iconIndex: 0 } : {}),
    });
    log('[agent] 已补建开始菜单快捷方式（Windows toast 认发送者靠它）：' + link);
  } catch (error) { log('[agent] 快捷方式处理失败：' + error.message); }
}

// 任务栏按窗口的 AppUserModelID 去开始菜单找同 ID 的快捷方式取图标与重启目标；找到的是
// 失效快捷方式（目标 exe 已不存在）或根本没有，就退回 exe 自身的图标资源（老版本是 Electron 原子）。
// 2026-09-23 本机实况：iss 加 AppUserModelID 之前装的安装版快捷方式没有 ID，同 ID 的只剩两张
// 开发期留下、指向已删 electron.exe 的死链——任务栏一直是默认图标、搜索里是旧图标。
// 打包形态每次启动自检：自己的快捷方式补 ID，带同 ID 的死链移进回收站（不硬删）。
function repairPackagedShortcuts() {
  const programs = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  const links = [];
  const collect = (dir, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory() && depth > 0) collect(full, depth - 1);
      else if (e.isFile() && /bridge/i.test(e.name) && e.name.toLowerCase().endsWith('.lnk')) links.push(full);
    }
  };
  collect(programs, 1);
  collect(app.getPath('desktop'), 0);
  const self = path.resolve(process.execPath).toLowerCase();
  // 「Electron.lnk」：旧版 exe 的版本信息还是 Electron 默认值，Electron 发通知时按产品名在开始菜单根目录自建的
  // 快捷方式（Windows 搜索里于是出现一个叫 Electron 的应用）。exe 改了正式产品名之后（version.json 的 productName，
  // 由 build/stage.ps1 写入）它不会再生成，指向本程序的那张移进回收站。
  const productName = String(loadJson(VERSION_PATH, {}).productName || '');
  const stray = path.join(programs, 'Electron.lnk');
  if (productName && productName !== 'Electron' && fs.existsSync(stray)) {
    try {
      const cur = shell.readShortcutLink(stray);
      if (cur.target && path.resolve(cur.target).toLowerCase() === self) {
        shell.trashItem(stray).then(
          () => log('[shortcuts] 旧版通知自建的 Electron.lnk 已移进回收站'),
          (error) => log('[shortcuts] Electron.lnk 清理失败：' + error.message));
      }
    } catch (error) { log('[shortcuts] 读 Electron.lnk 失败：' + error.message); }
  }
  for (const link of links) {
    try {
      const cur = shell.readShortcutLink(link);
      const target = cur.target ? path.resolve(cur.target).toLowerCase() : '';
      if (target === self) {
        if (cur.appUserModelId === APP_USER_MODEL_ID) continue;
        shell.writeShortcutLink(link, 'update', { ...cur, appUserModelId: APP_USER_MODEL_ID });
        log('[agent] 已给安装版快捷方式补 AppUserModelID：' + link);
      } else if (cur.appUserModelId === APP_USER_MODEL_ID && target && !fs.existsSync(cur.target)) {
        shell.trashItem(link).then(
          () => log('[agent] 同 AppUserModelID 的失效快捷方式已移进回收站：' + link),
          (error) => log('[agent] 失效快捷方式清理失败：' + error.message));
      }
    } catch (error) { log('[agent] 快捷方式自检失败：' + link + ' ' + error.message); }
  }
}

function trayTooltip() {
  const role = shellTitle();
  if (localPcPublicState().active) return t('{role} · {name} 正在使用此电脑', { role, name: localPcSourceName(localPcState.source) });
  if (agentCounts.askCount > 0 || agentCounts.busy) return agentSummary(agentCounts, role);
  return role;
}

// BRIDGE_TRAY_NATIVE=1：不用自绘面板，右键直接出原生菜单（排障 / 面板出问题时的退路）。
const TRAY_NATIVE = process.env.BRIDGE_TRAY_NATIVE === '1';
let trayMenu = null;

function refreshTray() {
  if (!tray || tray.isDestroyed?.()) return;
  try { tray.setToolTip(trayTooltip()); } catch {}
  trayMenu?.refresh();
}

function popNativeTrayMenu() {
  try {
    const template = toNativeTemplate(buildTrayModel(), (id, value) => {
      Promise.resolve(runTrayAction(id, value)).catch((error) => log('[tray] 动作 ' + id + ' 失败：' + error.message));
    });
    tray.popUpContextMenu(Menu.buildFromTemplate(template));
  } catch (error) { log('[tray] 原生菜单失败：' + error.message); }
}

function createTray() {
  // macOS 菜单栏用单色模板图（月桥），Windows 照旧用应用图标
  let image = macApp.trayImage({ nativeImage }) || nativeImage.createFromPath(appIconPath());
  if (image.isEmpty()) image = nativeImage.createEmpty();
  tray = new Tray(image);
  if (!TRAY_NATIVE) {
    try {
      trayMenu = createTrayMenu({
        BrowserWindow, ipcMain, screen: require('electron').screen, log,
        buildModel: buildTrayModel, onAction: runTrayAction,
        onWindow: (panel) => loadWatchdog?.watch(panel, { name: 'tray-menu' }),
      });
    } catch (error) { trayMenu = null; log('[tray] 面板初始化失败，回落原生菜单：' + error.message); }
  }
  refreshTray();
  // 冷启动不提前拉起隐藏的托盘渲染进程：鼠标移向托盘图标时再静默预热，闲置 60s 自动销毁回收
  tray.on('mouse-enter', () => { trayMenu?.prewarm(); });
  // macOS：左键显示主窗口、右键弹面板（同 Windows 托盘），只有面板改成贴着菜单栏图标往下展开
  if (macApp.wireStatusItem({ tray, panel: () => trayMenu, onShow: () => { trayMenu?.hide(); surfaceWindow(); }, fallback: popNativeTrayMenu })) return;
  tray.on('click', () => { trayMenu?.hide(); win?.show(); win?.focus(); });
  tray.on('right-click', () => { if (!trayMenu || !trayMenu.open()) popNativeTrayMenu(); });
}

// ───────────────────────── 全局快捷键 ─────────────────────────
//
// 「窗口不打开也在」是桌面 app 与「装在本地的网页」的分界线。键位表与校验在
// shortcuts.cjs（纯逻辑、可单测），这里只管注册、动作路由，外加一件原先被漏掉的事：
// globalShortcut.register 在组合键被别人占用时 **返回 false 而不抛异常**。此前那两行
// 急停键只 catch 异常——键没注册上时没有任何人会知道，安全网破了自己都不晓得。

let shortcutFailures = [];     // [{ id, accelerator, reason }]
let pendingAskCursor = 0;      // focus-pending 在多个待答之间轮换的游标

const savedShortcuts = () => {
  const raw = clientConfig().shortcuts;
  return raw && typeof raw === 'object' ? raw : {};
};

function writeShortcuts(next) {
  return Boolean(updateConfigFile(CONFIG_PATH, {}, (cfg) => {
    const out = { ...cfg };
    if (next && Object.keys(next).length) out.shortcuts = next;
    else delete out.shortcuts;
    return out;
  }, '[shortcuts] 写配置失败'));
}

// 亮出主窗（托盘/最小化/被别的窗口盖住，都走这一条）。
function surfaceWindow() {
  if (!win || win.isDestroyed()) return false;
  macApp.cancelHide(win);   // macOS：正在退全屏等着收起时被叫出来，别到点又收掉
  try { win.flashFrame(false); } catch {}
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  return true;
}

// 托盘「显示」、通知点击、第二实例：macOS 走 surfaceWindow（最小化的窗口要先还原才叫得回来），Windows 保持原来的 show + focus
function showMainWindow() {
  if (macShell.isMac()) { surfaceWindow(); return; }
  win?.show();
  win?.focus();
}

// 让前端做一件事。前端没接（还没加载完 / 旧前端）时至少窗口被亮了出来，不会崩。
function sendShortcutAction(action, payload = {}) {
  if (action === 'new-session') {
    const cw = pageWinMgr?.findForKey('claude');
    if (cw && !cw.isDestroyed()) {
      try { cw.flashFrame(false); } catch {}
      if (cw.isMinimized()) cw.restore();
      cw.show();
      cw.focus();
      try { cw.webContents.send('shortcut:action', { action, ...payload }); } catch {}
      return;
    }
  }
  surfaceWindow();
  send('shortcut:action', { action, ...payload });
}

const SHORTCUT_HANDLERS = {
  'quick-ask': () => toggleQuickWindow(),
  'toggle-window': () => {
    // 已经在眼前=收回去；被别的窗口盖住=拿到前面来。后者若也收窗，按下去像没反应。
    if (win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused()) { macApp.hideWindow(win); return; }
    surfaceWindow();
  },
  'focus-pending': () => {
    const asks = Array.isArray(agentState.asks) ? agentState.asks : [];
    if (!asks.length) { surfaceWindow(); return; }
    // 连按在多个待答之间轮换；待答数量变了也不会越界。
    const ask = asks[pendingAskCursor % asks.length];
    pendingAskCursor = (pendingAskCursor + 1) % asks.length;
    openAgentSession(ask.func, ask.sessionId);
  },
  'new-session': () => sendShortcutAction('new-session'),
  // 两把急停键（老版本一把管本机 Agent、一把管远程被控）现在管的是同一件事：agent 停止使用这台电脑
  'stop-local-pc': () => stopLocalPc(),
  'stop-remote-control': () => stopLocalPc(),
};

function applyShortcuts() {
  try { globalShortcut.unregisterAll(); } catch {}
  const { items } = shortcutSpec.resolve(savedShortcuts());
  const failures = [];
  let wanted = 0;
  for (const item of items) {
    if (!item.enabled || !item.accelerator) continue;
    const handler = SHORTCUT_HANDLERS[item.id];
    if (!handler) continue;
    wanted += 1;
    let ok = false;
    try { ok = globalShortcut.register(shortcutSpec.osAccelerator(item.accelerator), handler); }
    catch (error) { failures.push({ id: item.id, accelerator: item.accelerator, reason: error.message }); continue; }
    // false = 被别的程序（或另一只 bridge 壳）占着。不抛异常，所以必须显式判。
    // reason 存中文字典键，shortcutsPublicState() 下发时再按当前语言翻译。
    if (!ok) failures.push({ id: item.id, accelerator: item.accelerator, reason: '已被其他程序占用' });
  }
  shortcutFailures = failures;
  log(`[shortcuts] 注册 ${wanted - failures.length}/${wanted}`
    + (failures.length ? '，占用失败：' + failures.map((f) => `${f.id}(${f.accelerator})`).join('、') : ''));
  const state = shortcutsPublicState();
  broadcast('shortcut:state', state);
  emitLocalPcState();
  // 用户刚打开 quick-ask 快捷键且运行时已就绪：补一次预热
  if (!SMOKE_MODE && runtimeState.state === 'ready' && (!quickWin || quickWin.isDestroyed()) && isQuickAskShortcutEnabled()) {
    setTimeout(warmQuickWindow, 500).unref?.();
  }
  return state;
}

function isQuickAskShortcutEnabled() {
  try {
    const item = shortcutSpec.resolve(savedShortcuts()).items.find((i) => i.id === 'quick-ask');
    return Boolean(item && item.enabled && item.accelerator);
  } catch { return true; }
}

function shortcutsPublicState() {
  const { items, duplicates } = shortcutSpec.resolve(savedShortcuts());
  const failed = new Map(shortcutFailures.map((f) => [f.id, f.reason]));
  // shortcuts.cjs 里的 label 与占用原因是中文字典键，这里按当前语言翻好再给设置页。
  return {
    groups: shortcutSpec.GROUPS.map((group) => ({ ...group, label: t(group.label) })),
    items: items.map((item) => ({
      ...item,
      label: t(item.label),
      failure: failed.get(item.id) ? t(failed.get(item.id)) : '',
    })),
    duplicates,
  };
}

// ───────────────────────── Quick Ask 浮窗 ─────────────────────────
//
// 热键要「瞬间出现」：现建窗口 + 前端加载三四百毫秒起步，手感就废了。所以运行时一就绪
// 就在后台把它建好、加载完、藏着待命，热键只做 show/focus。backgroundThrottling 必须
// 关掉——藏着的窗口被节流后，第一次呼出会先卡一下才画出来。

// 窗口尺寸 = 可见卡片 + 前端 #app 那圈 24px 透明留白（留白是投影的画布：窗口给不够，
// 投影就被窗口矩形切成一块硬边灰方块，浅色桌面上一眼就看得见）。改这两个数要连着
// QuickAsk.svelte 里 #app 的 padding 一起看。
const QUICK_PAD = 24;
const QUICK_WIDTH = 696 + QUICK_PAD * 2;
const QUICK_MIN_HEIGHT = 56 + QUICK_PAD * 2;   // 只有输入条时的高度；有回答后由前端量了报上来
const QUICK_MAX_HEIGHT = 620;

let quickWin = null;
let quickLoadFailed = false;
let quickLoading = false;
let quickRetryTimer = null;
let quickRetryAttempt = 0;

const quickUrl = () => process.env.BRIDGE_QUICK_URL || (bridgeUrl().replace(/\/$/, '') + '/app/quick.html');

function clearQuickRetry() {
  if (quickRetryTimer) clearTimeout(quickRetryTimer);
  quickRetryTimer = null;
}

function syncQuickWindowState(target = quickWin) {
  if (!target || target.isDestroyed()) return;
  const snapshots = [
    ['runtime:state', runtimeState],
    ['update:state', updateState],
    ['local-pc:state', localPcPublicState()],
    ['agent:state', agentPublicState()],
    ['shortcut:state', shortcutsPublicState()],
  ];
  for (const [channel, payload] of snapshots) {
    try { target.webContents.send(channel, payload); } catch {}
  }
}

function scheduleQuickRetry() {
  if (quickRetryTimer || !quickWin || quickWin.isDestroyed() || isQuitting) return;
  const delay = Math.min(15_000, 500 * (2 ** Math.min(5, quickRetryAttempt++)));
  quickRetryTimer = setTimeout(() => {
    quickRetryTimer = null;
    loadQuickWindow('retry');
  }, delay);
  quickRetryTimer.unref?.();
}

function loadQuickWindow(reason = 'load') {
  const target = quickWin;
  if (!target || target.isDestroyed() || quickLoading) return;
  clearQuickRetry();
  quickLoading = true;
  quickLoadFailed = false;
  target.loadURL(quickUrl()).catch((error) => {
    if (quickWin !== target || target.isDestroyed()) return;
    quickLoadFailed = true;
    log(`[quick] ${reason} loadURL 失败：${error.message}`);
    scheduleQuickRetry();
  }).finally(() => {
    if (quickWin === target) quickLoading = false;
  });
}

function ensureQuickWindow() {
  if (quickWin && !quickWin.isDestroyed()) return quickWin;
  quickWin = new BrowserWindow({
    width: QUICK_WIDTH,
    height: QUICK_MIN_HEIGHT,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
      additionalArguments: ['--bridge-quick', ...(isAttach() ? ['--bridge-attach'] : [])],
      // 隐藏待命期间开启后台节流（零空转 CPU），呼出瞬间切为 false、收起恢复 true
      backgroundThrottling: true,
    },
  });
  quickWin.removeMenu();
  // macOS 走 floatPanel：不带 skipTransformProcessType 的话 Electron 会把整个进程改成「无程序坞」类型，应用菜单栏随之点不动
  if (!macApp.floatPanel(quickWin)) { try { quickWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch {} }
  quickWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // 点到别处就收起：一个浮窗没有理由赖在最前面。BRIDGE_QUICK_STICKY 供调试时钉住。
  quickWin.on('blur', () => { if (!process.env.BRIDGE_QUICK_STICKY) hideQuickWindow(); });
  quickWin.on('closed', () => {
    clearQuickRetry();
    quickWin = null;
    quickLoading = false;
    quickLoadFailed = false;
    quickRetryAttempt = 0;
  });
  // 成功判据用 did-navigate（错误页不触发）；did-finish-load 在加载失败、落到 Chromium 错误页时也会来，
  // 拿它清标记会把 did-fail-load 刚排上的重试取消掉（同主窗口，见 createWindow）。
  quickWin.webContents.on('did-navigate', () => {
    quickLoadFailed = false;
    quickRetryAttempt = 0;
    clearQuickRetry();
  });
  quickWin.webContents.on('did-finish-load', () => {
    quickLoading = false;
    syncQuickWindowState();
  });
  quickWin.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (isMainFrame === false || code === -3) return; // 子资源失败/主动中止导航不算整页坏掉
    quickLoading = false;
    quickLoadFailed = true;
    log(`[quick] 预热加载失败 ${code} ${desc} ${url}`);
    scheduleQuickRetry();
  });
  loadWatchdog?.watch(quickWin, { name: 'quick' });
  loadQuickWindow('warm');
  return quickWin;
}

function warmQuickWindow() {
  if (!serverHas('quick') || !isQuickAskShortcutEnabled()) return;   // 服务端没有快问页或用户关闭了该热键时不白建渲染进程
  try { ensureQuickWindow(); } catch (error) { log('[quick] 预热失败：' + error.message); }
}

function showQuickWindow() {
  // 服务端没有快问页：热键退而亮出主窗口，别弹一张 404 的浮窗
  if (!serverHas('quick')) { surfaceWindow(); return; }
  const w = ensureQuickWindow();
  if (!w || w.isDestroyed()) return;
  try { w.webContents.setBackgroundThrottling(false); } catch {}
  // 加载失败过的（bridge 当时还没起来）在这里补一次，不然浮窗永远是空白。
  if (quickLoadFailed || w.webContents.getURL() === '' || w.webContents.getURL() === 'about:blank') {
    loadQuickWindow('show');
  }
  // 出现在鼠标所在那块屏的上三分之一——多显示器下就是「我正看着的那块」。
  try {
    const { screen } = require('electron');
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const [width, height] = w.getSize();
    w.setPosition(
      Math.round(area.x + (area.width - width) / 2),
      Math.round(area.y + Math.max(24, Math.round(area.height * 0.2))),
    );
  } catch {}
  try { w.setAlwaysOnTop(true, 'pop-up-menu'); } catch {}
  w.show();
  w.focus();
  log('[quick] 呼出（focused=' + w.isFocused() + '）');
  w.webContents.send('quick:shown', { at: Date.now() });
}

function hideQuickWindow() {
  if (!quickWin || quickWin.isDestroyed() || !quickWin.isVisible()) return;
  quickWin.hide();
  log('[quick] 收起');
  quickWin.webContents.send('quick:hidden', {});
  try { quickWin.webContents.setBackgroundThrottling(true); } catch {}
  // 收起时把高度收回输入条，下次呼出不会先闪一个上次那么高的空壳。
  try { quickWin.setSize(QUICK_WIDTH, QUICK_MIN_HEIGHT); } catch {}
}

function toggleQuickWindow() {
  if (quickWin && !quickWin.isDestroyed() && quickWin.isVisible()) { hideQuickWindow(); return; }
  showQuickWindow();
}

function resizeQuickWindow(height) {
  if (!quickWin || quickWin.isDestroyed()) return false;
  const next = Math.max(QUICK_MIN_HEIGHT, Math.min(QUICK_MAX_HEIGHT, Math.round(Number(height) || 0)));
  const [, current] = quickWin.getSize();
  if (Math.abs(current - next) <= 1) return true;   // 差一两像素别抖
  try { quickWin.setSize(QUICK_WIDTH, next, false); return true; } catch { return false; }
}

function quickSessionAgent(sessionId, requested) {
  const explicit = String(requested || '').trim();
  if (explicit) return explicit;
  const id = String(sessionId || '');
  const run = (agentState.runs || []).find((entry) => entry.sessionId === id);
  const ask = (agentState.asks || []).find((entry) => entry.sessionId === id);
  return run?.func || ask?.func || 'claude';
}

// 「在主窗打开」：浮窗收起，主窗跳到这一轮——复用点通知回跳的同一条路。
function escalateQuick(sessionId, func) {
  hideQuickWindow();
  openAgentSession(quickSessionAgent(sessionId, func), String(sessionId || ''));
  return true;
}

// —— 拖出来的对话窗 ——
// Claude 分页把侧栏里的会话拖到主窗口外松手 = 新开一个只放这个对话的窗口（前端 ?solo=<会话 id>，
// SoloPage）。主窗口的 window.open 一律交给系统浏览器（见 createWindow），所以单开一条 IPC。
// 窗口不挂 preload：它只是一页对话，不该拿到主窗口那一整套本机能力（工作空间 IPC、嵌入浏览器挂载、
// 窗控配色……那些 handler 大多直接作用于主窗口 win）；页面按网页形态跑，登录态与主窗口同一个默认
// session（cookie / localStorage 共享）。同一个会话再拖一次 = 聚焦已开的那扇窗，不重复开。
const chatWindows = new Map();   // 会话 id -> BrowserWindow
const cardWindows = new Set();   // 无边框卡片窗口的 webContents id：cardwin:ctl 只认它们
// 独立分页窗口池（page-windows.cjs）：每个独立打开的分页是一扇完整能力的 BrowserWindow，同分页可多开。
let pageWinMgr = null;
function ensurePageWinMgr() {
  if (pageWinMgr) return pageWinMgr;
  pageWinMgr = createPageWindowManager({
    BrowserWindow,
    screen: require('electron').screen,
    shell,
    preloadPath: path.join(__dirname, 'preload.cjs'),
    windowStatePath: WINDOW_STATE_PATH,
    appIconPath,
    serverOrigin,
    trustedPageUrl,
    isAttach,
    hasWco: () => WCO_ENABLED && serverHas('wco'),
    wcoHeight: WCO_HEIGHT,
    windowChrome: macChrome,
    themeBg,
    loadJson,
    log,
    redactUrl,
    t,
    onWindowCreated: (pw, info) => {
      macWindows.attachWindow(pw);
      loadWatchdog?.watch(pw, {
        name: 'page-' + (info?.id || 'win'),
        onRecovered: () => { if (!pw.isDestroyed() && !pw.isVisible()) pw.show(); },
        onGiveUp: () => { macChrome.fallback(pw); if (!pw.isDestroyed() && !pw.isVisible()) pw.show(); },
      });
    },
    onChanged: (snapshot) => {
      syncMainBackgroundThrottling(win, snapshot?.items?.length || 0);
      broadcast('window:pages-changed', snapshot);
      macWindows.onWindowsChanged();
    },
  });
  return pageWinMgr;
}
function routeToPageWindow(payload = {}) {
  const key = String(payload?.key || '');
  const mgr = ensurePageWinMgr();
  const pw = key ? mgr.findForKey(key) : null;
  const target = (pw && !pw.isDestroyed()) ? pw : (win && !win.isDestroyed() ? win : null);
  if (!target) return { ok: false };
  try { target.flashFrame(false); } catch {}
  if (target.isMinimized()) target.restore();
  target.show();
  target.focus();
  try { target.webContents.send('window:route-action', { ...payload, routedTo: pw ? 'page' : 'main' }); } catch {}
  return { ok: true, routedTo: pw ? 'page' : 'main' };
}
// 卡片窗口自己的窗控（card-window-preload.cjs）：只作用于发消息的那扇卡片窗口
function cardWindowCtl(e, action) {
  if (!cardWindows.has(e.sender.id)) return false;
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!w || w.isDestroyed()) return false;
  if (action === 'min') w.minimize();
  else if (action === 'max') { if (w.isMaximized()) w.unmaximize(); else w.maximize(); }
  else if (action === 'close') w.close();
  return w.isMaximized();
}
const clampInt = (v, lo, hi, dflt) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; };
function openChatWindow(sender, payload = {}) {
  let target, origin;
  try { target = new URL(String(payload.url || '')); origin = new URL(sender.getURL()).origin; } catch { return { ok: false, error: 'bad url' }; }
  const solo = target.searchParams.get('solo') || '';
  if (target.origin !== origin || !/^[0-9a-zA-Z-]{8,80}$/.test(solo)) return { ok: false, error: 'not allowed' };
  const key = String(payload.key || solo);
  const open = chatWindows.get(key);
  if (open && !open.isDestroyed()) {
    if (open.isMinimized()) open.restore();
    open.show(); open.focus();
    return { ok: true, reused: true };
  }
  const width = clampInt(payload.width, 480, 1800, 800);
  const height = clampInt(payload.height, 420, 1600, 880);
  // 落点换算到指针所在那块屏的工作区里（拖到副屏就开在副屏；贴边松手也不会半扇窗落到屏幕外）
  const { screen } = require('electron');
  const px = clampInt(payload.x, -100000, 100000, NaN), py = clampInt(payload.y, -100000, 100000, NaN);
  const pt = Number.isFinite(px) && Number.isFinite(py) ? { x: px, y: py } : screen.getCursorScreenPoint();
  const wa = screen.getDisplayNearestPoint(pt).workArea;
  const w = Math.min(width, wa.width), h = Math.min(height, wa.height);
  const x = Math.min(Math.max(Number.isFinite(px) ? px : pt.x - 140, wa.x), wa.x + wa.width - w);
  const y = Math.min(Math.max(Number.isFinite(py) ? py : pt.y - 18, wa.y), wa.y + wa.height - h);
  const bg = /^#[0-9a-f]{6}$/i.test(String(payload.bg || '')) ? payload.bg : '#1f1f1e';
  const appIcon = appIconPath();
  // 工作台卡片窗口（?card=）：无边框，整扇窗就是那张卡——卡片自己的标题行当拖拽带、自带最小化 /
  // 放大 / 关闭（同卡片里的放大 / 关闭钮）。只挂一个极小的 preload，除了管自己这扇窗什么都不给。
  const isCard = !!target.searchParams.get('card');
  const cw = new BrowserWindow({
    x, y, width: w, height: h, minWidth: isCard ? 320 : 420, minHeight: isCard ? 240 : 400,
    show: false,
    ...(isCard ? { frame: false } : {}),
    title: String(payload.title || 'Claude').slice(0, 120),
    ...(fs.existsSync(appIcon) ? { icon: appIcon } : {}),
    backgroundColor: bg,
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false,
      ...(isCard ? { preload: path.join(__dirname, 'card-window-preload.cjs') } : {}),
    },
  });
  cw.removeMenu();
  if (isCard) {
    cardWindows.add(cw.webContents.id);
    const wcId = cw.webContents.id;
    const sendMax = () => { try { if (!cw.isDestroyed()) cw.webContents.send('cardwin:max', cw.isMaximized()); } catch { /* 窗口已关 */ } };
    cw.on('maximize', sendMax);
    cw.on('unmaximize', sendMax);
    cw.on('closed', () => cardWindows.delete(wcId));
  }
  cw.webContents.on('did-finish-load', () => { try { cw.webContents.setZoomFactor(1); } catch { /* 窗口已关 */ } });
  cw.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // 只许留在本站：页面里点了外链就交给系统浏览器，这扇窗不跳走
  cw.webContents.on('will-navigate', (e, url) => {
    try { if (new URL(url).origin === origin) return; } catch { /* 坏地址当外链 */ }
    e.preventDefault();
    if (/^https?:/i.test(url)) shell.openExternal(url);
  });
  cw.once('ready-to-show', () => { cw.show(); cw.focus(); });
  cw.on('closed', () => { if (chatWindows.get(key) === cw) chatWindows.delete(key); });
  chatWindows.set(key, cw);
  cw.loadURL(target.toString()).catch(() => {});
  return { ok: true };
}

// macOS 应用菜单（⌘C / ⌘V / ⌘Z 靠它才灵）：「退出」与托盘同走 requestQuit；语言切换后重建。非 macOS 什么都不做。
function installMacMenu() {
  macWindows.syncWindowTitles();
  macApp.installAppMenu({
    Menu, app, onQuit: () => requestQuit(), onShowLogs: () => shell.openPath(LOG_DIR), version: currentVersion().version,
    onCheckUpdate: () => { macUpdate.checkNow().catch((error) => log('[update] 检查更新失败：' + redactUrl(error.message))); },
    onNewWindow: () => { macWindows.openHomeWindow(); },
    onDuplicateWindow: () => { macWindows.duplicateWindow().catch((error) => log('[mac-windows] 复制窗口失败：' + (error?.message || error))); },
    onScreenshot: () => { macScreenshot.capture({ mode: 'region' }).catch((error) => log('[mac-screenshot] 截图失败：' + (error?.message || error))); },
    canOpenWindow: Boolean(serverOrigin()),
    windowItems: macWindows.windowMenuItems(),
  });
  macWindows.refreshDockMenu();
}

// 切换界面语言。网页每次启动与用户切换时、本地页面（设置向导 / 控制台）切换时都会来这一下：
// 改内存里的语言，值变了才写 client.json，立刻重建托盘菜单，并广播给所有窗口（'i18n:lang'）。
// 通知、对话框、横幅、窗口标题等其余文案下次出现时即为新语言。
function applyUiLang(value) {
  const lang = i18n.normalizeLang(value);
  if (!lang) return false;
  const changed = i18n.setLang(lang);
  if (savedUiLang() !== lang) {
    updateConfigFile(CONFIG_PATH, {}, (cfg) => ({ ...cfg, ui: { ...(cfg.ui || {}), lang } }), '[i18n] 写界面语言失败');
  }
  if (changed) {
    log('[i18n] 界面语言 → ' + lang);
    refreshTray();
    installMacMenu();
    broadcast('i18n:lang', { lang });
    broadcast('shortcut:state', shortcutsPublicState());   // 设置页的快捷键清单是主进程翻好的
  }
  return true;
}

function registerIpc() {
  // ── 界面语言（机制见 i18n.cjs 顶部）──
  // 同步读：preload 在页面脚本之前要拿到它（本地页面据此选文案；网页 localStorage 为空时据此补种）。
  // saved=false 表示从没选过（按中文），preload 不据此补种网页偏好。
  ipcMain.on('i18n:get-lang', (e) => {
    try { e.returnValue = { lang: i18n.getLang(), saved: Boolean(savedUiLang()) }; }
    catch { e.returnValue = { lang: i18n.getLang(), saved: false }; }
  });
  ipcMain.handle('i18n:set-lang', (_e, lang) => ({ ok: applyUiLang(lang), lang: i18n.getLang() }));
  ipcMain.handle('app:version', () => currentVersion());
  ipcMain.handle('window:open-chat', (e, payload) => openChatWindow(e.sender, payload || {}));
  ipcMain.handle('window:open-page', (e, payload) => ensurePageWinMgr().open(e.sender, payload || {}, win));
  ipcMain.handle('window:list-pages', () => ensurePageWinMgr().list());
  ipcMain.handle('window:focus-page', (_e, payload) => ensurePageWinMgr().focusByKey(payload?.key));
  ipcMain.handle('window:close-page', (_e, payload) => ensurePageWinMgr().closeByKey(payload?.key));
  ipcMain.handle('window:focus-main', () => ({ ok: surfaceWindow() }));
  ipcMain.handle('window:route-to-page', (_e, payload) => routeToPageWindow(payload || {}));
  ipcMain.handle('cardwin:ctl', (e, action) => cardWindowCtl(e, String(action || '')));
  // 当前窗口有没有焦点 / 看不看得见（变化时另推 'window:attention'），前端常驻动画据此降帧
  ipcMain.handle('window:attention', (e) => windowAttention(BrowserWindow.fromWebContents(e.sender) || win));
  // 前端主题变化时同步 WCO 窗控按钮配色（深色壁纸→白 glyph，浅色内容页→深 glyph）。
  // 顺带同步窗口 backgroundColor：拖拽改窗口大小时新露出的那一条是这个色（页面还没画到），
  // 恒为浅色的话暗色主题下每次缩放都闪一道白边。
  ipcMain.handle('chrome:overlay', (e, opts) => {
    // 哪个窗口的页面发来的就改哪个窗口的底色与 WCO 窗控配色（主窗口 / 独立分页窗口 / 服务控制台 / 「访问信息」小窗）
    const target = BrowserWindow.fromWebContents(e.sender) || win;
    if (!target || target.isDestroyed()) return false;
    try {
      if (opts?.bg && /^#[0-9a-f]{6}$/i.test(String(opts.bg))) target.setBackgroundColor(String(opts.bg));
      if (!target.__hasWco) return true;
      if (macChrome.setColors(target, opts)) return true;
      target.setTitleBarOverlay({
        color: String(opts?.color || '#00000000'),
        symbolColor: String(opts?.symbolColor || '#5b5b57'),
        height: WCO_HEIGHT,
      });
      return true;
    } catch { return false; }
  });
  ipcMain.handle('app:show-in-folder', (_e, file) => shell.showItemInFolder(String(file || LOG_FILE)));
  ipcMain.handle('app:open-external', (_e, url) => /^https?:\/\//i.test(String(url || '')) ? shell.openExternal(url) : false);

  // ── 工作区协同：截当前窗口内容（agent 的 workspace.screenshot 走这里拿真像素）──
  // rect 用 CSS 像素（渲染层 getBoundingClientRect 同系，capturePage 自己乘 DPR）；
  // 不传 rect = 整窗。返回 PNG dataURL，渲染层转交 bridge 的 /api/ui/answer。
  ipcMain.handle('app:capture', async (e, rect) => {
    try {
      const r = rect && rect.width > 0 && rect.height > 0
        ? { x: Math.max(0, Math.round(rect.x)), y: Math.max(0, Math.round(rect.y)), width: Math.round(rect.width), height: Math.round(rect.height) }
        : undefined;
      const img = await e.sender.capturePage(r);
      if (!img || img.isEmpty()) return null;
      return 'data:image/png;base64,' + img.toPNG().toString('base64');
    } catch { return null; }
  });

  // ── 原生「另存为」（去 web 化）：聊天产物卡 / 预览器的下载入口在桌面壳走系统保存对话框 ──
  // payload.path=产物在本机的绝对路径（客户端/服务端/附着三形态 bridge 都跑在本机，
  // 能直拷就不绕 loopback HTTP，20GB 也秒起）；拿不到本地文件（文件夹 zip、衍生转码）
  // 回落 payload.url 下载——will-download 里同样弹「另存为」，默认落「下载」目录。
  const pendingSaveNames = new Map();   // url（去 #）→ { name, at }，will-download 认领
  const PENDING_SAVE_MAX = 256;
  const PENDING_SAVE_TTL_MS = 10 * 60_000;
  const prunePendingSaveNames = (now = Date.now()) => {
    for (const [key, entry] of pendingSaveNames) {
      if (now - Number(entry?.at || 0) < PENDING_SAVE_TTL_MS) continue;
      pendingSaveNames.delete(key);
    }
    while (pendingSaveNames.size > PENDING_SAVE_MAX) {
      pendingSaveNames.delete(pendingSaveNames.keys().next().value);
    }
  };
  const rememberPendingSaveName = (key, name) => {
    const now = Date.now();
    prunePendingSaveNames(now);
    pendingSaveNames.delete(key);
    pendingSaveNames.set(key, { name, at: now });
    prunePendingSaveNames(now);
  };
  const takePendingSaveName = (key) => {
    const entry = pendingSaveNames.get(key);
    pendingSaveNames.delete(key);
    if (!entry || Date.now() - Number(entry.at || 0) >= PENDING_SAVE_TTL_MS) return '';
    return entry.name;
  };
  const sanitizeSaveName = (s) => String(s || '').split('').filter((c) => c.charCodeAt(0) >= 32).join('').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 150);
  // 测试钩（同 BRIDGE_DRAG_DRYRUN 先例）：系统对话框是原生模态，自动化里点不到——
  // 干跑档跳过最后那一下 dialog/popup，参数校验与分支全部照走。
  const DIALOG_DRYRUN = process.env.BRIDGE_DIALOG_DRYRUN === '1';
  ipcMain.handle('app:save-as', async (e, payload) => {
    const name = sanitizeSaveName(payload?.name) || 'download';
    const absPath = typeof payload?.path === 'string' ? payload.path.trim() : '';
    const url = String(payload?.url || '');
    const owner = BrowserWindow.fromWebContents(e.sender) || win;
    if (absPath) {
      try {
        const st = await fsp.stat(absPath);
        if (st.isFile()) {
          if (DIALOG_DRYRUN) return { ok: true, dryRun: true, mode: 'copy', defaultPath: path.join(app.getPath('downloads'), name) };
          const r = await dialog.showSaveDialog(owner, {
            title: t('另存为'),
            defaultPath: path.join(app.getPath('downloads'), name),
          });
          if (r.canceled || !r.filePath) return { ok: false, canceled: true };
          await fsp.copyFile(absPath, r.filePath);
          return { ok: true, path: r.filePath };
        }
      } catch { /* 本地读不到（沙箱/衍生物）→ 走 URL 下载 */ }
    }
    if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'no source' };
    if (DIALOG_DRYRUN) return { ok: true, dryRun: true, mode: 'download', name };
    const key = url.split('#')[0];
    rememberPendingSaveName(key, name);
    try { e.sender.downloadURL(url); } catch (error) {
      pendingSaveNames.delete(key);
      return { ok: false, error: String(error?.message || error) };
    }
    return { ok: true, queued: true };
  });
  // ── 原生右键菜单（去 web 化）：renderer 侧 document 委托收集上下文（页面自绘菜单
  // preventDefault 过的事件不会送来，天然不打架），这里出真系统菜单。编辑动作直接打在
  // 来源 webContents 上（wc.cut/copy/paste 即 Chromium 原生编辑命令，含输入法/富文本）。
  ipcMain.handle('app:context-menu', (e, info = {}) => new Promise((resolve) => {
    const wc = e.sender;
    const items = [];
    if (info.editable) {
      items.push(
        { label: t('剪切'), accelerator: 'CmdOrCtrl+X', click: () => wc.cut() },
        { label: t('复制'), accelerator: 'CmdOrCtrl+C', click: () => wc.copy() },
        { label: t('粘贴'), accelerator: 'CmdOrCtrl+V', click: () => wc.paste() },
        { type: 'separator' },
        { label: t('全选'), accelerator: 'CmdOrCtrl+A', click: () => wc.selectAll() },
      );
    } else if (info.selection) {
      items.push({ label: t('复制'), accelerator: 'CmdOrCtrl+C', click: () => wc.copy() });
    }
    const link = typeof info.link === 'string' && /^https?:\/\//i.test(info.link) ? info.link : '';
    if (link) {
      if (items.length) items.push({ type: 'separator' });
      items.push(
        { label: t('在浏览器中打开链接'), click: () => shell.openExternal(link) },
        { label: t('复制链接地址'), click: () => clipboard.writeText(link) },
      );
    }
    if (info.image && Number.isFinite(info.x) && Number.isFinite(info.y)) {
      if (items.length) items.push({ type: 'separator' });
      items.push({ label: t('复制图片'), click: () => wc.copyImageAt(Math.round(info.x), Math.round(info.y)) });
    }
    if (!items.length) { resolve(false); return; }
    if (DIALOG_DRYRUN) { resolve({ dryRun: true, items: items.filter((i) => i.label).map((i) => i.label) }); return; }
    Menu.buildFromTemplate(items).popup({
      window: BrowserWindow.fromWebContents(wc) || undefined,
      callback: () => resolve(true),
    });
  }));

  // ── 原生消息框：替代 window.alert/confirm（Chromium 弹窗带「127.0.0.1:8787 显示」，
  // window.prompt 在 Electron 干脆不实现）。按钮/文案由 renderer 传入，这里限幅防滥用。
  ipcMain.handle('app:message-box', async (e, opts = {}) => {
    if (DIALOG_DRYRUN) return { response: Number.isInteger(opts.defaultId) ? opts.defaultId : 0, dryRun: true };
    const owner = BrowserWindow.fromWebContents(e.sender) || win;
    const r = await dialog.showMessageBox(owner, {
      type: ['none', 'info', 'error', 'question', 'warning'].includes(opts.type) ? opts.type : 'info',
      message: String(opts.message || '').slice(0, 2000) || ' ',
      detail: opts.detail ? String(opts.detail).slice(0, 4000) : undefined,
      buttons: Array.isArray(opts.buttons) && opts.buttons.length
        ? opts.buttons.slice(0, 4).map((b) => String(b).slice(0, 40))
        : [t('确定')],
      defaultId: Number.isInteger(opts.defaultId) ? opts.defaultId : 0,
      cancelId: Number.isInteger(opts.cancelId) ? opts.cancelId : undefined,
      noLink: true,
    });
    return { response: r.response };
  });

  // 原生「选择文件夹」：三个 agent 的「新建项目」在桌面壳里直接唤起它，不再走自建目录浏览。
  // createDirectory 让系统对话框自带「新建文件夹」，所以「建一个全新的空项目」也在这里闭环。
  ipcMain.handle('app:pick-directory', async (e, opts = {}) => {
    if (DIALOG_DRYRUN) return { canceled: true, dryRun: true };
    const owner = BrowserWindow.fromWebContents(e.sender) || win;
    const raw = String(opts.defaultPath || '').trim();
    let defaultPath;
    if (raw) { try { if (fs.statSync(raw).isDirectory()) defaultPath = path.resolve(raw); } catch {} }
    const r = await dialog.showOpenDialog(owner, {
      title: t('选择项目工作空间文件夹'),
      buttonLabel: t('选为工作空间'),
      defaultPath,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths[0]) return { canceled: true };
    return { canceled: false, path: path.resolve(r.filePaths[0]) };
  });

  // 页面里任何下载（save-as 队列的、<a download> 直点的）统一走系统「另存为」，
  // 不再出现浏览器式的静默落盘/无名下载条；断线续传与失败清理也在 downloads.cjs。
  const downloadGuard = createDownloadGuard({
    takeName: takePendingSaveName,
    rememberName: rememberPendingSaveName,
    sanitizeName: sanitizeSaveName,
    downloadsDir: () => app.getPath('downloads'),
    isOnline: () => require('electron').net.isOnline(),
    notify: createFailureNotifier({
      Notification,
      showMessage: ({ title, body }) => { dialog.showMessageBox({ type: 'warning', title, message: title, detail: body, buttons: [t('确定')] }).catch(() => {}); },
      log,
    }),
    log,
  });
  downloadGuard.attach(session.defaultSession);
  // agent 浏览器在自己的分区里（见 AGENT_BROWSER_PARTITION），面板里点下载也得走系统另存为。
  try { downloadGuard.attach(session.fromPartition(AGENT_BROWSER_PARTITION)); } catch { /* 分区未就绪 */ }
  // 挂在 will-quit：before-quit 之后退出仍可能被取消，那时不能把正在下的东西停掉。
  // 其余 will-quit 监听此刻也都会跑到，清理完用 app.exit 收尾，不再走一遍退出流程。
  app.on('will-quit', (event) => {
    if (!downloadGuard.busy()) return;
    event.preventDefault();
    downloadGuard.shutdown().finally(() => app.exit());
  });
  // ── 连接哪台服务端（连接页 / 设置页「服务器」）──
  // 同步版：preload 在页面脚本之前就要知道服务端是不是在本机、本机在它那儿的设备 id。
  // 设备 id 不解密令牌（deviceIdFor）：这是同步 IPC，渲染进程在等它才往下跑。
  ipcMain.on('connection:sync', (e) => {
    try {
      const spec = serverSpec();
      e.returnValue = { origin: spec.origin, local: Boolean(spec.local), deviceId: deviceIdFor(spec.origin) };
    } catch { e.returnValue = { origin: '', local: false, deviceId: '' }; }
  });
  ipcMain.handle('connection:state', () => connectionPublicState());
  ipcMain.handle('connection:probe', (_e, origin) => probeServerOrigin(String(origin || '')));
  ipcMain.handle('connection:set', (_e, payload) => setServerConnection(payload || {}));
  // S1-1 地址自愈：服务器页面交来的候选地址 / 推来的新地址（只认当前所连服务器的页面；换之前先验签，见 followServerOrigin）
  ipcMain.handle('connection:remember', (e, payload) => rememberServerAddress(e, payload || {}));
  ipcMain.handle('connection:follow', (e, payload) => followServerOrigin(e, payload || {}));
  // 连接页「返回」（从托盘「换服务器…」进来、没改）：服务好好的就直接回主页，不重启——以前走 runtime:restart，
  // 本机服务端会被 taskkill 后重拉，正在跑的会话全断（审查）。启动还在路上就回启动页等它；服务没起来才（重新）连接 / 拉起。
  ipcMain.handle('connection:back', async (e) => {
    let from = '';
    try { from = e.senderFrame?.url || ''; } catch {}
    if (!/^file:/i.test(from) || !trustedPageUrl(from)) return { ok: false };   // 只给本包自带的连接页
    if (runtimeState.state === 'ready' && bridgeUpDone && isProvisioned()) { await switchMainToBridge(); return { ok: true }; }
    await showBootPage();
    if (!bridgeStarts) startBridge().catch((error) => setRuntime('error', error.message));
    return { ok: true, starting: true };
  });
  // ── 这台电脑当设备 ──
  ipcMain.handle('device:state', () => (deviceAgent ? deviceAgent.status() : null));
  // 网页主动要求（比如刚登录完）：被吊销后的「缓一缓」解开，服务端按这次登录是不是吊销之后的来决定
  ipcMain.handle('device:refresh', (_e, payload) => {
    deviceRegHold = '';
    noteDevicePage(payload);
    // 没登记上且服务端说了原因（被吊销）：带上 reason / message，网页据此提示；老网页只看 ok，多出的字段无妨
    return ensureDeviceRegistered({ fromPage: true }).then((link) => ({
      ok: Boolean(link), state: deviceAgent?.status() || null, ...(!link && deviceRegRefusal ? deviceRegRefusal : {}),
    }));
  });
  // 页面启动拿到身份后报一次当前账号：归属对不上就改登记。不解「被吊销后暂停登记」——没有登记、又在暂停里的不登记。
  ipcMain.handle('device:sync', (_e, payload) => {
    noteDevicePage(payload);
    const origin = serverOrigin();
    if (!deviceLink() && deviceRegHold && deviceRegHold === origin) return { ok: false, held: true };
    return ensureDeviceRegistered({ fromPage: true }).then((link) => ({ ok: Boolean(link) }));
  });
  // ── 本机服务端（安装时勾了「同时在本机装服务端」）的设置向导与「访问信息」──
  // 除 server:open 外都只认本包自带的页面、且这台电脑的服务端是本机服务端（localSetupSender，S9）。
  ipcMain.handle('server:state', async (e) => {
    requireLocalSetup(e);
    const { serverState } = await loadServerSetupModule();
    // autostartDefault：第一次设置好时主进程会不会替人打开开机自启（向导「高级」里据此显示开关的初值，见 defaultManagedAutostart）
    return { ...serverState(), autostartDefault: autostartWouldDefault() };   // 不含访问令牌
  });
  ipcMain.handle('server:probe-port', async (e, payload = {}) => {
    requireLocalSetup(e);
    const { probePort, suggestPort } = await loadServerSetupModule();
    const port = Number(payload?.port);
    // 壳只在回环上试绑，局域网开不开都一样：在 0.0.0.0 上试绑会让 Windows 防火墙给 bridge-client 弹警报（壳自己从不对外监听）。
    // 只绑了某个网卡地址的程序这里认不出，由 server-run（node.exe 本来就要监听 0.0.0.0）兜底，退出码 3
    const host = '127.0.0.1';
    const r = await probePort({ port, host, token: String(serverConfig().token || '') });
    if (r.status === 'bridge' || r.status === 'other') r.suggest = await suggestPort(port, { host });
    return r;
  });
  ipcMain.handle('server:check-claude', (e, payload) => { requireLocalSetup(e); return checkClaudeCredential(payload || {}); });
  ipcMain.handle('server:init', async (e, payload) => {
    requireLocalSetup(e);
    // 还没选过服务器就直接进了向导：这一步起就是本机服务端
    if (!serverSpec().kind) {
      if (!serverLink.hasServerComponent(INSTALL_ROOT)) throw new Error(t('此电脑未安装服务端组件，请重新安装并勾选「同时在本机安装 Bridge 服务端」'));
      saveServerChoice({ kind: 'managed' });
    }
    const { initServer, isServerInitialized: setupDone } = await loadServerSetupModule();
    const firstSetup = !setupDone();   // 第一次设置（不是「重新配置」）：设置好后默认打开开机自启（S1-3）
    // 重新配置正在跑的本机服务端 = 停掉旧实例按新配置拉起：有轮在跑会断、临时地址会换——先问一句（S1-5 / S1-1 的临时地址确认）
    if (!firstSetup && hostsLocalServer()) {
      const { live } = await serverLiveTurns();
      const prompt = updateGate.reconfigurePrompt({ live, temporary: publicAddr.kind === 'temporary' });
      if (prompt) {
        const parent = BrowserWindow.fromWebContents(e.sender) || undefined;
        const r = await dialog.showMessageBox(parent, prompt);
        // 取消不是失败：回 cancelled，向导回到表单（不标红），服务端照旧在跑
        if (r.response !== 0) return { cancelled: true, message: updateGate.ut('已取消：服务端照旧按原配置运行。') };
      }
    }
    const result = initServer(payload || {});
    if (firstSetup) defaultManagedAutostart();
    forgetServerSpec();    // S14：端口可能刚改过，别按 1 秒前记住的旧地址等服务就绪
    forgetPrimaryRoot();   // 工作空间根刚写进 config.json，别用初始化前记住的那个
    log(`[server-setup] initialized, workspace=${result.workspace} port=${result.port} lan=${result.allowLan}`);
    // S6：就绪后停在向导上（公网访问 → 完成页给人看令牌与地址），点「进入 bridge」再切——finishBridgeUp 看 onWizardPage()
    // S3：从远端服务器改连本机时运行时早就拉起过，bootRuntime 会直接返回、向导永远卡在「启动」——先清掉闸门。
    // 重新配置（服务正在跑）同样走这里：startBridge → launchOwnRuntime 先停旧实例再按新配置拉起。
    runtimeBooted = false;
    bootRuntime().catch((error) => setRuntime('error', error.message, { error: error.stack }));
    refreshTray();
    return result;
  });
  ipcMain.handle('server:access', async (e) => {
    requireLocalSetup(e);
    const { accessInfo } = await loadServerSetupModule();
    return accessInfo();
  });
  ipcMain.handle('server:public-access', (e, payload = {}) => {
    requireLocalSetup(e);
    const op = ['get', 'set', 'restart'].includes(payload?.op) ? payload.op : 'get';
    return localPublicAccess(op, payload?.body && typeof payload.body === 'object' ? payload.body : {});
  });
  // 完成页 / 「访问信息」的「手机扫码连接」（S1-2）：{ op: 'new'|'wait'|'cancel'|'revoke', id?, status? }
  ipcMain.handle('server:pair', (e, payload = {}) => {
    requireLocalSetup(e);
    const op = ['new', 'wait', 'cancel', 'revoke'].includes(payload?.op) ? payload.op : 'new';
    return localPairConnect(op, payload || {});
  });
  // 向导完成页「进入 bridge」/ 编辑形态「取消」：放开 S6 的停留，主窗口切到服务端页面（服务还没起来就先回启动页照常拉起）
  // 向导「分页」：装扩展、登各家账号，{ op, body } → 本机服务端白名单接口的回包（server-api.cjs）
  ipcMain.handle('server:api', (e, payload = {}) => {
    requireLocalSetup(e);
    return localServerApi(payload?.op, payload?.body && typeof payload.body === 'object' ? payload.body : {});
  });
  ipcMain.handle('server:enter', async (e) => {
    requireLocalSetup(e);
    if (bridgeUpDone && runtimeState.state === 'ready') { await switchMainToBridge(); return { ok: true }; }
    await showBootPage();
    // 冷启动 / 重启还在路上（比如启动页转圈时从托盘点了「重新配置…」又取消）：等它就绪自己切过去，别再起第二次
    if (!bridgeStarts) startBridge().catch((error) => setRuntime('error', error.message));
    return { ok: true, starting: true };
  });
  // 「访问信息…」「重新配置…」入口：托盘之外，本机服务端自己的网页（设置 › 连接与更新）也能调——只开本地窗口，不回任何数据
  ipcMain.handle('server:open', (_e, mode) => openServerSetup(mode === 'access' ? 'access' : 'edit'));
  // ── 原生文件系统 ──
  // fresh：用户主动刷新（F5 / 右键「刷新」）时跳过列表缓存
  ipcMain.handle('workspace:list', (_e, payload) => listWorkspace(payload, Boolean(payload && typeof payload === 'object' && payload.fresh)));
  // 前端离开某个位置（换位置 / 关掉文件面板）：收掉它的目录监听（只对非递归监听的位置有意义，见 ensureWorkspaceWatch）
  ipcMain.handle('workspace:release', (_e, locationId) => releaseWorkspaceWatches(String(locationId || '')));
  ipcMain.handle('workspace:locations', () => publicWorkspaceLocations());
  ipcMain.handle('workspace:add-location', (e) => chooseWorkspaceLocation(BrowserWindow.fromWebContents(e.sender) || win));
  ipcMain.handle('workspace:remove-location', (_e, locationId) => removeWorkspaceLocation(locationId));
  ipcMain.handle('workspace:mkdir', (_e, payload) => workspaceMkdir(payload));
  ipcMain.handle('workspace:create-file', (_e, payload) => workspaceCreateFile(payload));
  ipcMain.handle('workspace:compress-wizard', (_e, payload) => workspaceCompressWizard(payload));
  ipcMain.handle('workspace:rename', (_e, payload) => workspaceRename(payload));
  ipcMain.handle('workspace:trash', (_e, payload) => workspaceTrash(payload));
  ipcMain.handle('workspace:move', (_e, payload) => workspaceTransfer(payload, 'move'));
  ipcMain.handle('workspace:copy', (_e, payload) => workspaceTransfer(payload, 'copy'));
  ipcMain.handle('workspace:open', (_e, payload) => workspaceOpen(payload, false));
  ipcMain.handle('workspace:open-with', (_e, payload) => workspaceOpen(payload, true));
  ipcMain.handle('workspace:reveal', (_e, payload) => workspaceReveal(payload));
  ipcMain.handle('workspace:inspect', (_e, payload) => workspaceInspect(payload));
  ipcMain.handle('workspace:thumbnail', (_e, payload) => workspaceThumbnail(payload));
  ipcMain.handle('workspace:write-text', (_e, payload) => workspaceWriteText(payload));
  ipcMain.handle('workspace:write-b64', (_e, payload) => workspaceWriteB64(payload));
  ipcMain.handle('workspace:search', (_e, payload) => searchWorkspaceNative(payload));
  ipcMain.handle('workspace:import-files', (e, payload) => importWorkspaceSelection(payload, false, BrowserWindow.fromWebContents(e.sender) || win));
  ipcMain.handle('workspace:import-directory', (e, payload) => importWorkspaceSelection(payload, true, BrowserWindow.fromWebContents(e.sender) || win));
  ipcMain.handle('workspace:import-paths', (_e, payload) => importWorkspacePaths(payload));
  ipcMain.handle('workspace:recent', (_e, payload) => workspaceRecent(payload));
  ipcMain.handle('workspace:save-as', (e, payload) => exportWorkspaceFile(payload, BrowserWindow.fromWebContents(e.sender) || win));
  ipcMain.handle('workspace:dir-sizes', (e, payload) => workspaceDirSizes(e.sender, payload));
  ipcMain.handle('clipboard:write-files', (_e, payload) => writeWorkspaceClipboard(payload));
  ipcMain.handle('clipboard:paste-workspace', (_e, payload) => pasteWorkspaceClipboard(payload));
  ipcMain.handle('clipboard:clear-own', () => clearOwnClipboard());
  ipcMain.handle('browser:mount', (_e, payload) => mountBrowser(String(payload?.targetId || ''), payload?.bounds, payload?.viewport));
  ipcMain.handle('browser:capture', (_e, payload) => captureBrowser(String(payload?.targetId || '')));
  // 同层浏览器（见 LAYERED_BROWSER）：preload 同步问一次开没开；画布可见性订阅；画布上的输入
  ipcMain.on('browser:layered', (e) => { e.returnValue = { on: LAYERED_BROWSER }; });
  ipcMain.handle('browser:sink', (e, payload) => setLayeredSink(e.sender, payload));
  ipcMain.on('browser:input', (e, payload) => layeredInput(e.sender, payload));
  ipcMain.on('browser:diag', (e, msg) => { if (layeredSinkKind(e.sender)) log('[browser] 画布：' + String(msg || '').slice(0, 300)); });
  ipcMain.handle('browser:unmount', (_e, payload) => {
    const id = String(payload?.targetId || '');
    // 带 targetId 只在「自己正是当前挂载者」时让位——keep-alive 分页里 Claude/Codex/
    // dimensio 面板共存，后台面板清理时绝不能把前台面板正展示的视图停走。
    if (id && mountedTarget && mountedTarget !== id) return { ok: true, skipped: true };
    if (id) { const e = browserViews.get(id); if (e) parkToRenderHost(e); if (mountedTarget === id) mountedTarget = ''; }
    else hideBrowserViews();
    return { ok: true };
  });
  ipcMain.handle('update:check', () => checkUpdate());
  macUpdate.registerIpc(ipcMain);   // 只在 macOS 上注册（其它平台是空操作），由 platform/mac-update.cjs 自己接
  ipcMain.handle('update:download', () => downloadUpdate());
  // payload.mode：不给 = 本机点的（要问就问）；'now' = 设置页「立即安装」（正等空闲时）
  ipcMain.handle('update:install', (_e, payload) => installUpdate({ mode: payload?.mode === 'now' ? 'now' : 'ask', source: 'user' }));
  ipcMain.handle('update:cancel-wait', () => cancelPendingInstall());
  ipcMain.handle('update:state', () => updateState);
  ipcMain.handle('runtime:state', () => runtimeState);
  ipcMain.handle('runtime:restart', () => startBridge());
  // ── 服务进程（壳原生控制台；bridge 停着也能用）──
  ipcMain.handle('server-process:status', (_e, opts) => serverProcessStatus({ fresh: Boolean(opts && opts.fresh) }));
  ipcMain.handle('server-process:action', (_e, payload) =>
    serverProcessAction(payload || {}).catch((error) => ({ ok: false, error: String(error?.message || error) })));
  ipcMain.handle('server-process:logs', () => serverProcessLogs());
  ipcMain.handle('server-process:open', () => ({ ok: showConsoleWindow('页面') }));
  ipcMain.handle('server-process:close', () => {
    if (consoleWin && !consoleWin.isDestroyed()) consoleWin.close();
    return { ok: true };
  });
  // 危险动作的问法与网页控制台同源（server-process.cjs 的 DANGER_PROMPTS），
  // 一次性下发给控制台页面，省得两边各写一套文案。
  // confirmQuit：退出 App 前，本机服务端（managed）还有人在用就先确认（默认开）；managed：这台电脑的服务端是不是壳托管的
  // keepOnline（managed 才有）：插电时保持在线（S1-3，默认开），附带 keepOnlineHolding / onBattery / acSleepMin（电源计划里插电
  // 闲置多少分钟睡眠，0 = 从不，null = 读不出），设置页「连接与更新」据此写那行小字
  const spPrefs = async () => ({
    autoOpen: autoConsoleEnabled(), confirmQuit: quitConfirmEnabled(), managed: serverSpec().kind === 'managed',
    ...(serverSpec().kind === 'managed' ? await keepOnlinePublicState() : {}),
  });
  ipcMain.handle('server-process:prefs', async () => ({ ...(await spPrefs()), prompts: serverProcess.dangerPrompts() }));
  ipcMain.handle('server-process:set-prefs', (_e, payload) => {
    if (payload && typeof payload.autoOpen === 'boolean') setAutoConsole(payload.autoOpen);
    if (payload && typeof payload.confirmQuit === 'boolean') setQuitConfirm(payload.confirmQuit);
    if (payload && typeof payload.keepOnline === 'boolean') setKeepOnline(payload.keepOnline);
    return spPrefs();
  });
  // 服务回来后回到 app：主窗可能还停在离线缓存页上，重载一次才是真页面。
  ipcMain.handle('server-process:focus-app', async () => {
    if (!win || win.isDestroyed()) return { ok: false, error: t('主窗口未打开') };
    const reachable = await probeBridge();
    if (reachable) {
      const url = win.webContents.getURL();
      if (!url || !url.startsWith(bridgeUrl())) await win.loadURL(bridgeUrl()).catch(() => {});
      else win.webContents.reload();
    }
    win.show();
    win.focus();
    return { ok: true, reachable };
  });
  ipcMain.handle('server-process:open-path', (_e, target) => {
    const file = String(target || '');
    if (!file) return { ok: false };
    // 文件 → 定位到它；目录 → 直接打开。控制台只会传自己报出来的那几条路径。
    try {
      if (fs.existsSync(file) && fs.statSync(file).isDirectory()) shell.openPath(file);
      else shell.showItemInFolder(file);
      return { ok: true };
    } catch (error) { return { ok: false, error: String(error?.message || error) }; }
  });
  // ── 本机 Agent 桌面能力 ──
  ipcMain.handle('local-pc:state', () => localPcPublicState());
  ipcMain.handle('local-pc:set-mode', (_e, mode) => requestLocalPcMode(mode));
  ipcMain.handle('local-pc:stop', () => stopLocalPc());
  ipcMain.handle('local-pc:set-options', (_e, patch) => requestLocalPcOptions(patch));
  ipcMain.handle('local-pc:forget-app', (_e, key) => forgetLocalPcApp(key));
  ipcMain.handle('web-bridge:guide', () => guideWebBridgeInstall());
  // ── 长任务通知 ──
  ipcMain.handle('agent:state', () => agentPublicState());
  ipcMain.handle('agent:set-notify', (_e, enabled) => { setNotifyTasks(!!enabled); return agentPublicState(); });
  // ── 全局快捷键 ──
  ipcMain.handle('shortcut:state', () => shortcutsPublicState());
  ipcMain.handle('shortcut:set', (_e, payload) => {
    // accelerator: 字符串=改键；''=关掉这一条；null/undefined=恢复默认。
    const result = shortcutSpec.patch(savedShortcuts(), payload?.id, payload?.accelerator);
    if (!result.ok) return { ok: false, error: result.error, state: shortcutsPublicState() };
    if (!writeShortcuts(result.saved)) return { ok: false, error: t('配置保存失败，请查看 desktop.log'), state: shortcutsPublicState() };
    return { ok: true, state: applyShortcuts() };
  });
  ipcMain.handle('shortcut:reset', () => {
    writeShortcuts({});
    return applyShortcuts();
  });
  // ── Quick Ask 浮窗 ──
  ipcMain.handle('quick:close', () => { hideQuickWindow(); return { ok: true }; });
  ipcMain.handle('quick:resize', (_e, payload) => ({ ok: resizeQuickWindow(payload?.height) }));
  ipcMain.handle('quick:escalate', (_e, payload) => ({ ok: escalateQuick(payload?.sessionId, payload?.func) }));

  // ── 拖出到任意应用（#8）：native startDrag ──
  // renderer 不持绝对路径（工作空间行只报 locationId+rel，主进程解析+越界校验）；
  // 聊天产物卡持有 admin 语义下的绝对路径，走 drag:start 的存在性校验。
  // Windows 上 startDrag 进 DoDragDrop 模态循环——handle 的 promise resolve＝拖拽结束，
  // renderer 靠这个时点清内部拖拽态（拖回自己窗口的内部移动分支正是靠这段窗口期活着）。
  const startNativeDrag = async (sender, files) => {
    const list = [...new Set(files.filter((p) => typeof p === 'string' && p.trim()).map((p) => path.resolve(p)))]
      .filter((p) => fs.existsSync(p))
      .slice(0, 100);
    if (!list.length) return { ok: false, error: 'no draggable paths' };
    let icon = null;
    try { icon = await app.getFileIcon(list[0]); } catch { /* 回落 app 图标 */ }
    if (!icon || icon.isEmpty()) { try { icon = nativeImage.createFromPath(appIconPath()); } catch { /* 空图标也能拖 */ } }
    if (!icon) icon = nativeImage.createEmpty();
    // 测试钩：DoDragDrop 是模态循环，无真实鼠标输入的自动化里不可判定——
    // 干跑档只跳过最后这一下系统调用，校验/解析/图标全部照走。
    if (process.env.BRIDGE_DRAG_DRYRUN === '1') return { ok: true, count: list.length, dryRun: true };
    sender.startDrag(list.length === 1 ? { file: list[0], icon } : { files: list, icon });
    return { ok: true, count: list.length };
  };
  ipcMain.handle('drag:start', (e, payload) =>
    startNativeDrag(e.sender, Array.isArray(payload?.paths) ? payload.paths : [])
      .catch((error) => ({ ok: false, error: String(error?.message || error) })));
  ipcMain.handle('drag:workspace', async (e, payload) => {
    const rels = Array.isArray(payload?.rels) ? payload.rels.slice(0, 100) : [];
    const locationId = String(payload?.locationId || 'primary');
    const files = [];
    for (const rel of rels) {
      try {
        const hit = resolveWorkspace(String(rel), locationId);
        await assertWorkspacePath(hit);
        files.push(hit.target);
      } catch { /* 越界/不存在的项跳过 */ }
    }
    return startNativeDrag(e.sender, files)
      .catch((error) => ({ ok: false, error: String(error?.message || error) }));
  });
  // drag:url —— 只有 URL、没有本机路径可用的东西（Vertex 生成的图/视频/音频、非本机身份的
  // 上传物、历史会话里只剩下载链接的图片）：主进程用窗口自己的 session 把它下到临时目录，
  // 再走同一个 startNativeDrag。本机 8787 上几十 MB 也就几百毫秒，用户手还按着；真慢到松了
  // 手，DoDragDrop 见不到按下的按键会立即返回，没有副作用。
  // 临时文件【不能】在 promise resolve 时就删——微信/Explorer 常在 Drop 之后才异步读源文件；
  // 改为启动时清 24h 前的旧目录，退出时再清 1h 前的。
  const DRAG_TMP = path.join(app.getPath('temp'), 'bridge-drag-out');
  const pruneDragTmp = (maxAgeMs) => {
    let names = [];
    try { names = fs.readdirSync(DRAG_TMP); } catch { return; }
    const now = Date.now();
    for (const n of names) {
      const dir = path.join(DRAG_TMP, n);
      try { if (now - fs.statSync(dir).mtimeMs > maxAgeMs) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  };
  pruneDragTmp(24 * 3600e3);
  app.on('will-quit', () => pruneDragTmp(3600e3));
  const DRAG_EXT_BY_MIME = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/svg+xml': 'svg', 'image/avif': 'avif',
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
    'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/flac': 'flac', 'audio/webm': 'weba',
    'application/pdf': 'pdf', 'text/markdown': 'md', 'text/plain': 'txt', 'text/html': 'html', 'application/json': 'json', 'text/csv': 'csv', 'application/zip': 'zip',
  };
  const dispositionName = (h) => {
    if (!h) return '';
    const star = /filename\*\s*=\s*utf-8''([^;]+)/i.exec(h);
    if (star) { try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')); } catch {} }
    const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(h);
    return plain ? plain[1].trim() : '';
  };
  ipcMain.handle('drag:url', async (e, payload) => {
    const url = String(payload?.url || '');
    if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'bad url' };
    const wanted = sanitizeSaveName(payload?.name);
    // 只放行鉴权类头（Authorization / x-*）：renderer 是自家页面，但头名单还是收紧为好。
    const headers = {};
    if (payload?.headers && typeof payload.headers === 'object') {
      for (const [k, v] of Object.entries(payload.headers)) if (/^(authorization|x-[\w-]+)$/i.test(k) && typeof v === 'string') headers[k] = v;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    let partialDir = '';
    try {
      const res = await e.sender.session.fetch(url, { headers, credentials: 'include', signal: ctrl.signal });
      if (!res.ok) return { ok: false, error: 'HTTP ' + res.status };
      if (Number(res.headers.get('content-length') || 0) > 2e9) return { ok: false, error: 'too large' };
      let name = wanted || sanitizeSaveName(dispositionName(res.headers.get('content-disposition')));
      if (!name) {
        // bridge 的文件接口都是 /api/file?path=… 这类固定 pathname，真实文件名在查询串里
        try {
          const u = new URL(url);
          const hint = u.searchParams.get('name') || u.searchParams.get('path') || u.searchParams.get('file') || u.pathname;
          name = sanitizeSaveName(decodeURIComponent(hint).split(/[\\/]/).pop() || '');
        } catch {}
      }
      if (!name) name = 'file';
      if (!/\.[A-Za-z0-9]{1,8}$/.test(name)) {
        const ext = DRAG_EXT_BY_MIME[String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()];
        if (ext) name += '.' + ext;
      }
      const dir = path.join(DRAG_TMP, randomBytes(6).toString('hex'));
      await fsp.mkdir(dir, { recursive: true });
      partialDir = dir;
      const file = path.join(dir, name);
      await streamPipeline(Readable.fromWeb(res.body), fs.createWriteStream(file));
      // 残缺的文件交给资源管理器就会被当成完整的拷走
      const total = expectedBodyBytes(res.headers);
      const received = (await fsp.stat(file)).size;
      if (total !== null && received !== total) throw new Error(t('下载不完整（{received}/{total}）', { received, total }));
      partialDir = '';
      return await startNativeDrag(e.sender, [file]);
    } catch (error) {
      if (partialDir) await fsp.rm(partialDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      return { ok: false, error: String(error?.message || error) };
    } finally { clearTimeout(timer); }
  });

  // ── 开机自启（设置页开关）：注册表 Run 键 + --hidden 静默到托盘；安装器放的启动文件夹快捷方式也算（autostart.cjs）──
  // 只在打包形态支持：开发跑 electron.exe 时注册的是 electron 本体，纯坑。
  ipcMain.handle('autostart:state', () => autostart.state());
  ipcMain.handle('autostart:set', (_e, enabled) => {
    if (!app.isPackaged) return { ok: false, error: t('开发模式不支持开机自启'), ...autostart.state() };
    try {
      autostart.set(Boolean(enabled));
      return { ok: true, ...autostart.state() };
    } catch (error) {
      return { ok: false, error: String(error?.message || error), ...autostart.state() };
    }
  });
}

// bridge-workspace:// 读不到的文件：同一路径一分钟只记一次，最多记着 200 条
const workspaceProtocolMisses = new Map();
function noteWorkspaceProtocolMiss(url, reason) {
  const key = String(url || '').slice(0, 400);
  const now = Date.now();
  if (now - Number(workspaceProtocolMisses.get(key) || 0) < 60_000) return;
  workspaceProtocolMisses.set(key, now);
  while (workspaceProtocolMisses.size > 200) workspaceProtocolMisses.delete(workspaceProtocolMisses.keys().next().value);
  let shown = key;
  try { shown = decodeURIComponent(key); } catch {}
  log(`[workspace] 本地协议读不到 ${shown}：${reason}`);
}

// before-quit 覆盖正常退出；下面两条覆盖主进程未捕获异常与其它直接 exit 路径。
// uncaughtExceptionMonitor 只旁听并清理，不吞异常，Electron 仍按原语义崩溃并留下诊断。
process.once('uncaughtExceptionMonitor', (error, origin) => {
  killOwnedBridgeTreesSync(`${origin || 'uncaughtException'}: ${error?.message || error}`);
});
process.once('exit', () => {
  killOwnedBridgeTreesSync();
});

// 本地页的原版字体（随安装包带在 desktop/visuals/client/，见 visuals-css.cjs）
require('./visuals-css.cjs').createVisualsCss({ pageDir: __dirname }).install(app);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // 第二实例带 --hidden（自启快捷方式与设置开关同时在场的重复拉起）保持静默；
  // 用户显式双击 exe 启动的才亮窗。
  app.on('second-instance', (_event, argv) => {
    if (Array.isArray(argv) && argv.includes('--hidden')) return;
    showMainWindow();
  });
  app.whenReady().then(async () => {
    registerIpc();
    macChrome.install(session.defaultSession);
    macWindows.install();   // 占 defaultSession 唯一的 webRequest.onBeforeRequest（带路径 filter；全仓目前无其它调用）
    reconcileInstall();
    macUpdate.onStartup();
    ensureToastIdentity();   // Windows toast 的发送者身份，必须在建窗/发通知之前钉好
    createDevice();          // 这台电脑当设备：登记与设备通道等服务端连上后再开（startBridge）
    if (!SMOKE_MODE) void startWebBridge();   // Web Bridge 扩展随时能连进来（agent 列浏览器时现查）
    syncLocalPcAccessibility();
    protocol.handle('bridge-workspace', async (request) => {
      try {
        const url = new URL(request.url);
        const parts = url.pathname.replace(/^\/+/, '').split('/').filter(Boolean).map((part) => decodeURIComponent(part));
        const locationId = parts[0] === 'primary' || /^loc-[a-f0-9]{16}$/.test(parts[0] || '') ? parts.shift() : 'primary';
        const hit = resolveWorkspace(parts.join('/'), locationId);
        await assertWorkspacePath(hit);
        const { target } = hit;
        const stat = await fsp.stat(target);
        if (!stat.isFile()) return new Response('not found', { status: 404 });
        const total = stat.size;
        const match = /^bytes=(\d*)-(\d*)$/i.exec(request.headers.get('range') || '');
        let start = 0, end = Math.max(0, total - 1), status = 200;
        if (match && total > 0) {
          start = match[1] ? Number(match[1]) : 0;
          end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
          if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= total) {
            return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
          }
          status = 206;
        }
        const headers = {
          'Content-Type': fileType(target),
          'Content-Length': String(total ? end - start + 1 : 0),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'private, max-age=0, must-revalidate',
          ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${total}` } : {}),
        };
        if (request.method === 'HEAD' || total === 0) return new Response(null, { status, headers });
        const body = Readable.toWeb(fs.createReadStream(target, { start, end }));
        return new Response(body, { status, headers });
      } catch (error) {
        // 文件不存在回 404（以前一律 403，md 裂图排查时分不清「路径错了」还是「越界被拒」）；同一路径一分钟记一次
        const missing = error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
        noteWorkspaceProtocolMiss(request.url, missing ? 'not found' : String(error?.message || error));
        return new Response(missing ? 'not found' : 'forbidden', { status: missing ? 404 : 403 });
      }
    });
    // GPU / 网络 / 工具进程掉了留痕（「主页白屏 = GPU 进程重启」以前无从取证）
    app.on('child-process-gone', (_event, details) => {
      if (!details || details.reason === 'clean-exit') return;
      log(`[app] 子进程退出：${details.type}${details.name ? '（' + details.name + '）' : ''} ${details.reason} exit=${details.exitCode}`);
    });
    installMacMenu();
    loadWatchdog = macLoadWatchdog.install({ log, powerMonitor });   // 启动时页面加载被钥匙串弹窗卡死（整窗纯黑）的兜底，非 macOS 不装
    createWindow();
    createTray();
    macApp.watchManualUpdate({ run: checkManualUpdate, log });
    macMapping.start();
    // S1-1：本机服务端的公网地址常显在托盘「访问信息」上，换了发通知（每分钟问一次本机服务端；连远端时什么都不做）
    startPublicAddressWatch();
    // S1-3：插拔电源时「插电时保持在线」跟着抓放，托盘里那行小字跟着变
    for (const ev of ['on-ac', 'on-battery']) {
      powerMonitor.on(ev, () => { applyKeepOnline(ev === 'on-ac' ? '插上电源' : '改用电池'); refreshTray(); });
    }
    detectContainerRedirect().catch(() => {});
    // 全局快捷键（呼出 / 导航 / 两个急停）。急停键的组合刻意难复现：一个权限面的 agent
    // 不该能轻易自己按出另一把钥匙。键位表 + 占用失败上报见 shortcuts.cjs / applyShortcuts。
    applyShortcuts();
    // 就绪过才直接拉起运行时；否则由对应的设置向导完成后经 bootRuntime 启动。
    // 附着形态无向导，永远直接进 bootRuntime——配置缺失由 attachHostBridge 在启动页报错。
    if (isProvisioned()) bootRuntime().catch((error) => setRuntime('error', error.message, { error: error.stack }));
    else setRuntime('idle', serverSpec().kind === 'managed' ? t('等待初始化') : t('未连接服务器'));
  });
}

app.on('activate', () => { if (!macWindows.handleActivate()) surfaceWindow(); });   // macOS 点程序坞图标：副窗可见时优先聚焦副窗，否则叫回主窗口
app.on('before-quit', () => {
  isQuitting = true;
  macMapping.stop();
  try { webBridgeHub?.close(); } catch {}
  // 附着形态 bridge 继续跑：注销宿主，后续浏览器会话回落 headless（尽力而为）。
  if (hostRegTimer) { clearInterval(hostRegTimer); hostRegTimer = null; }
  registerBrowserHost(true);
  stopBridge();
  for (const watcher of workspaceWatchers.values()) { try { watcher.close(); } catch {} }
  workspaceWatchers.clear();
  releaseWorkspaceWatches('', { close: true });
  for (const timer of workspaceWatchRetries.values()) clearTimeout(timer);
  workspaceWatchRetries.clear();
  workspaceWatchFailures.clear();
  if (workspaceEventTimer) { clearTimeout(workspaceEventTimer); workspaceEventTimer = null; }
  workspaceEventQueue.clear();
  clearMainRetry();
  if (axTimer) { clearInterval(axTimer); axTimer = null; }
  try { stopAgentWatch(); } catch {}
  if (keepOnlineTimer) { clearTimeout(keepOnlineTimer); keepOnlineTimer = null; }
  try { keepOnlineCtl?.apply(false, '退出'); } catch {}
  try { globalShortcut.unregisterAll(); } catch {}
  clearQuickRetry();
  if (healthTimer) { clearInterval(healthTimer); healthTimer = null; }
  try { if (quickWin && !quickWin.isDestroyed()) quickWin.destroy(); } catch {}
  try { if (consoleWin && !consoleWin.isDestroyed()) consoleWin.destroy(); } catch {}
  try { pageWinMgr?.closeAll('退出'); } catch {}
  for (const cw of chatWindows.values()) { try { if (!cw.isDestroyed()) cw.destroy(); } catch {} }
  chatWindows.clear();
  try { deviceAgent?.stop('退出'); deviceAgent?.dispose(); } catch {}
  try { hideLocalPcIndicator(); } catch {}
  try { loadLocalPcModule().then((m) => m.shutdownDesktop?.()).catch(() => {}); } catch {}
  if (deviceRegTimer) { clearInterval(deviceRegTimer); deviceRegTimer = null; }
  for (const proxy of Object.values(cdpProxies)) { try { proxy.closeAll(); } catch {} }
  try { brokerServer?.close(); } catch {}
  for (const entry of browserViews.values()) {
    detachBrowserView(entry);
  }
  browserViews.clear();
  try { if (renderHost && !renderHost.isDestroyed()) renderHost.destroy(); } catch {}
  try { trayMenu?.dispose(); } catch {}
  try { tray?.destroy(); } catch {}
});
app.on('window-all-closed', () => { /* tray app: explicit quit only */ });
