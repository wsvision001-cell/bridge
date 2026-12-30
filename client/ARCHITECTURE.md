# bridge-client 架构

2026-10-21 起（「全部上 VPS」改版）：**Claude 跑在服务器上，桌面客户端是瘦客户端**。
一个安装包，客户端始终装；「本机服务端」是可选组件（默认勾上），装了它这台电脑自己就能当服务器。

```
   这台电脑（bridge-client.exe，Electron）                         bridge 服务端（VPS / 别的电脑 / 这台电脑自己）
 ┌──────────────────────────────────────────┐                ┌───────────────────────────────────────────┐
 │ 主窗口 = 服务端的网页（同源、种登录 cookie） │ ◄── HTTPS ────► │ src/server.mjs  Claude / 扩展 / 会话 / 工作空间 │
 │ 托盘 · 通知 · 全局快捷键 · 更新器           │                │  ├ /api/device/*  设备通道（SSE 下发、POST 回传）│
 │ 设备服务 device-agent（纯出站） ───────────┼── 设备令牌 ───►│  ├ /d/<令牌>/client/*  客户端更新分发          │
 │  ├ 看屏幕 / 鼠标键盘 / UI Automation       │                │  └ /api/admin/*  服务端控制台（含公网访问）     │
 │  ├ 终端（node-pty）/ 文件 / 端口转发         │                └───────────────────────────────────────────┘
 │  └ 内置浏览器（WebContentsView + CDP 转发） │
 │ 本机服务端（可选）：runtime\node.exe + app\ │  ← 装了组件、选了「用这台电脑当服务器」时由壳拉起与守护
 └──────────────────────────────────────────┘
```

---

## 一、定死的设计决策

### D1 — Claude 只跑在服务端

客户端不再本地跑 Claude / Codex / dimensio，也不再有「AI 请求经家里主机中继出网」那条链路（中继、配对码、
`role.json` 角色二选一都已下线）。手机、网页、桌面看到的是同一套会话。这台电脑的能力（屏幕、键鼠、命令、文件、
浏览器）经**设备通道**交给服务端上的 agent 用。

### D2 — 设备通道纯出站

`desktop/device-agent.cjs`：用设备令牌对服务端开一条 SSE（`GET /api/device/stream`），收到 op 在本机执行、
`POST /api/device/result` 回传；流式 op（终端、端口转发）按 opId 分块串行回传。不在这台电脑上开任何入站端口——
服务端在 VPS 上还是就在本机（127.0.0.1）都走同一条路。设备令牌按服务器 origin 各存一份（`config\device.json`，
Electron safeStorage 加密），换服务器再换回来不用重新登记。

热路径上别抖（R1/R2）：高频小 op（端口转发 `http.request`、分块读 / 追加写）的状态广播节流到一秒一次（尾随那次必达），
端口转发不点亮「正在操作这台电脑」，分块读写一秒最多点一次；主进程的 `local-pc:state` / `runtime:state` 广播与托盘刷新
在 250ms 内合并；preload 的同步 `connection:sync` 只读设备 id、不解密令牌（`server-link.readDeviceId`，按 origin 记住），
一页只问一次，设备 id 跟着 `local-pc:state` 就地更新。

### D3 — 三种服务端，同一个壳（`desktop/server-link.cjs`）

`config\client.json` 的 `server.kind`：

| kind | 是什么 | 壳管不管它的生死 |
|---|---|---|
| `remote` | 别处的服务端（VPS 等），登录走网页 | 不管，只连接 |
| `attach` | 这台电脑上已有、由它自己托管的 bridge 工程（维护者家里那台） | 不管，连不上才代拉一次 `task-server.vbs` |
| `managed` | 本安装包自带的服务端组件 | 管：拉起、守护、退出时停 |

老安装的 `role.json` 在没有 `server` 字段时自动换算（`attachRoot` → attach，`role:server` → managed，其余 → 未选）。

### D4 — 程序与数据分离

程序装在 `%LOCALAPPDATA%\Programs\bridge-client`（更新时整个替换）；`%LOCALAPPDATA%\bridge-client\config` 放壳自己的设置，
`...\data` 放本机服务端的一切可变状态（经 `BRIDGE_DATA_ROOT` 导出程序树）。便携模式（exe 同级 `portable.flag`）全部跟着程序走。
`desktop/main.cjs` 的 `CLIENT_HOME` 与 `agent/client-config.mjs` 的 `baseDir()` 必须同一套算法。

### D5 — 单文件安装器 + 可选组件

`bridge-client-setup-<版本>.exe`（Inno Setup，免管理员）。始终装：Electron 壳、`agent\`、bridge 源码 `app\src` 与精简 node-pty
（设备执行层就是这份源码里的模块）；组件「本机服务端」再装 `app\public`、完整 `node_modules` 与便携 Node `runtime\`。
默认安装类型是「客户端 + 本机服务端」——公开渠道只有这个安装包，默认只装客户端会让没有服务器的新人第一屏就走进死路；
升级沿用上次的类型 / 组件，老「成为客户端」安装升级时照旧只装客户端（`[Code] InitializeWizard`）。
为什么不用 Node SEA：bridge 是纯 ESM 且依赖原生模块、要 spawn `claude.exe`，单文件安装器同样「给你一个文件」，还白得快捷方式、卸载、覆盖升级。

### D6 — 本机服务端只问最少必要配置

设置向导只管工作空间、端口、谁能连接、Claude 认证（再加一步公网访问）；扩展、多用户、全局助手、dimensio 的厂商 key
都在 bridge 自己的设置页 / 服务端控制台里配。向导与命令行共用 `agent/server-setup.mjs` 一份实现，只写 bridge 原生的
`data\config.json`——不发明别的配置格式，重跑时保留令牌和没提到的字段（向导是补配置的门，不是重置器）。

---

## 二、原生桌面层如何分工

- **启动**：先同步显示本地 `boot.html`，后台连服务端（或拉起本机服务端）；就绪后种登录 cookie、登记设备、
  原位淡出切到服务端页面。窗口、托盘、单实例、进程退出收尸都在主进程。
- **工作区**：服务端在本机（attach / managed）时，工作空间与用户显式添加的位置由主进程持有；renderer 只拿不透明位置 ID + 相对路径，
  列表、索引搜索、新建、重命名、移动、复制、保存、导入、另存为走 preload IPC，删除进回收站，打开 / 定位调 Windows Shell。
  原文件预览走 `bridge-workspace://` 流协议（MIME、HEAD、Range），路径解析拒绝绝对路径、`..` 与经链接逃出授权根；
  文件不存在回 404、越界回 403，同一路径一分钟记一次日志（排查 md 裂图）。
  二进制写入 `workspace.writeB64(rel, b64, locationId, { overwrite })`（md 编辑器给侧栏位置 / 整盘里的笔记插图）：上级文件夹不在就建
  （先确认最近一层已存在的上级解析后仍在位置内），同名默认自动改名，回实际落点。不覆盖时原子占名（硬链接 / 排他复制，撞名换下一个），
  并发写同一个名字各落一份、不会互相顶掉；覆盖时 rename 遇 Windows 的 EPERM / EBUSY 退避重试。
  服务端在远端时，网页里的工作空间是服务器上的，本机文件只能上传过去（`connection.isLocal()` 分流）。
- **浏览器**：每个页签是主进程创建的 `WebContentsView`；agent 的 CDP 经 broker 转发（`cdp-proxy.cjs`：webContents.debugger +
  每次启动新秘密 + 方法白名单），不开调试端口。同层模式下页面离屏渲染、画在网页的画布上，画布输入经 `layered-input.cjs`
  送回页面；离屏窗口的 `sendInputEvent` 到不了独立进程的帧（沙盒、跨站 iframe），由 `oopif-input.cjs` 命中后发到帧自己的 CDP 会话
  （一段连续滚动只有开头等命中，后面沿用落点、后台核对）；
  agent 与手机的远端点击经 `cdp-proxy.cjs` 走同一个路由器，子会话的事件不转给 CDP 客户端。
- **下载**：主窗口与浏览器面板两个会话的下载都由 `desktop/downloads.cjs` 看护——弹系统「另存为」，断线退避续传，
  2 分钟没有新字节或续不上就取消、删掉未完成的文件并发通知，点通知用原会话重下；退出程序时没下完的一并清掉。
  离线时不计次，先通知一次在等网络，累计半小时仍无进展按失败处理。
  内核丢了重连请求的（几个下载同时断线时会有），从头重下到原来的位置，最多三次；重下的应答与断线前对不上
  （类型、校验信息、总长）就不写盘，按失败通知。已知限制：内核自己发起的重连若被服务端收下却很久不回响应头，
  与丢了重连分不出来，也会从头下；已收 64 MB 以上的多等半分钟。
  是否收全要与途中记下的总长比：内核收完时会把总长改写成实收字节数，完成那一刻的两个数恒等。
  覆盖已有文件时内核先写「名称 (1)」，收齐才替换，所以失败清理只删认得出是本次半成品的文件，认不准的只在通知里报位置。
  preload 的 `app.verifiedDownloads` 告诉网页壳会核对、网页不必自己收取，它与 `downloads.cjs` 不能只留一个。
- **长任务**：主进程定时只读轮询服务端，驱动三件事——有轮在跑时不让系统睡、任务栏角标与进度条、跑完 / 等你回答时发 Windows toast
  （窗口正被盯着时不弹）。放主进程是因为窗口一藏，渲染进程就被节流。
- **边界**：IPC 只认本包自带的页面（`file://` 且在程序目录里）与当前服务端的页面；本机服务端设置向导那几条通道更严，
  只给本地页、且这台电脑的服务端就是本机服务端（见四）。主窗口只在这两类页面之间导航，别的地址交给系统浏览器。

---

## 三、这台电脑当设备：权限档

Electron 主进程是 Windows 桌面权限的唯一持有者，agent 进程拿不到 Electron / Node 能力。档位存 `client.json` 的 `localPc.mode`：

- `off`：设备通道不连，服务端看到的是离线；
- `observe`（默认）：能看屏幕、读界面、用 agent 自己的内置浏览器；要动鼠标键盘、跑命令、读写文件时先弹窗问人；
- `control`：全部放行。

分级在 `local-pc-policy.cjs`（opClass / decide）里逐次硬校验，提示词和工具定义不构成权限边界。使用时有常驻状态条、
托盘「立即停止」、审计日志，以及全局急停 `Ctrl+Alt+Shift+F11`。

---

## 四、本机服务端（managed）

### 生命周期

`main.cjs launchOwnRuntime` 用 `runtime\node.exe` 起 `agent\server-run.mjs --no-open`，它只做环境导向（数据根、监听地址、
按量 key）再起 `app\src\server.mjs`。先查端口归属（`server-setup.mjs probePort`）：

| 端口上 | 处理 |
|---|---|
| 空闲 | 正常拉起 |
| 就是这份配置起的 bridge（带本配置令牌问 `/api/auth` 回 admin） | 沿用它，不起第二个 |
| 另一套 bridge / 别的程序 / 系统保留端口 | 报错并给出处理（托盘「重新配置…」换端口），**不再**把别人的服务当成自己 |

探测先**不带令牌**问一次 `/api/auth`，认得出是 bridge 才带管理员令牌再问（试端口时撞上抓包代理、开发服务器，令牌不外泄）；
连上了却没有 HTTP 应答（超时、非 HTTP、连上就断）算「别的程序」。壳（`bridge-client.exe`）调它时只在 **127.0.0.1** 上试绑——
在 0.0.0.0 上试绑会让 Windows 防火墙给壳弹一次警报，而壳自己从不对外监听；只绑了某个网卡地址的程序壳认不出，由 `server-run`
（node.exe 本来就要监听 0.0.0.0）兜底、退出码 3。壳等服务就绪时也要认出 self（`waitForBridge` 的 verify），不只看 `/healthz`。

重启 / 重新配置 / 控制台「停止」都走 `stopOwnRuntime`：本壳 spawn 的杀进程树；**沿用来的**实例（`bridgeProc` 管不到）先确认
端口上是 self，再按端口（netstat）找到监听进程 `taskkill /T`。之后等**旧实例所在的端口**（重新配置可能换了端口）不再应答，
再查新端口有没有别人、拉新实例；旧实例 8 秒还不退就报错，不静默沿用旧配置。

`server-run.mjs` 退出码：0 正常（含沿用）、2 还没设置好（壳把主窗口带回设置向导，不再按默认值悄悄初始化）、3 端口被占、
75 服务端请求重启（壳立刻拉起），其余算意外：1s→2s→4s… 最长 30s 退避重启，10 分钟内第 6 次停下报错并发通知。
退出 App 会停服；还有任务在跑或别的设备连着时先问（`client.json localServer.confirmQuit`）。

### 设置向导（`desktop/server-setup.html`）

欢迎 → 基础（工作空间、谁能连接、端口实时探测）→ 接入 Claude（订阅令牌 / API Key 二选一，先联网验证）→
写配置并启动 + 公网访问 → 完成（令牌、地址、下一步）。同一页还有两种打开方式：`?mode=edit`（托盘「重新配置…」，主窗口里，
预填、令牌保留）与 `?mode=access`（托盘「访问信息…」，单独小窗）。

IPC（`preload.cjs` 的 `BridgeDesktop.serverSetup`）：

| 通道 | 作用 |
|---|---|
| `server:state` | 预填现状（工作空间、端口、局域网地址、Claude 认证现状）。**不含访问令牌** |
| `server:probe-port` | 端口归属 + 建议的空闲端口（只在回环上试绑，见上） |
| `server:check-claude` | 经 Chromium 网络栈验证凭据：订阅令牌打一次 max_tokens:1 的请求，API Key 列一次模型。系统代理是直连时先探本机代理端口（Clash 7897 等，与 bridge 的 `net-proxy.mjs` 同一份列表），经它去问。**只有 401 拦住**；403 多半是出口 IP 被拒（「Request not allowed」），跟凭据无关，与没网一样算「验证不了」：先存、提醒检查代理 |
| `server:init` | 写配置（`agent/server-setup.mjs initServer`）并拉起 / 重启服务端；回结果（含令牌）只给这一页 |
| `server:access` | 完成页 / 访问信息：令牌、本机与局域网地址 |
| `server:public-access` | 转发服务端 `/api/admin/public-access`（GET / POST / restart），壳用本机管理员令牌走回环，令牌不进页面 |
| `server:enter` | 完成页「进入 bridge」/ 编辑形态「取消」 |
| `server:open` | 打开访问信息小窗或重新配置（托盘、设置页入口；只开本地窗口，不回数据） |

除 `server:open` 外，这些通道只认本包自带的页面、且这台电脑的服务端就是本机服务端（`localSetupSender`）——连远端服务器时，
远端网页调不到它们，拿不到本机服务端的管理员令牌，也改不了它的配置。

几处容易踩的时序：

- **从远端服务器改连本机**：运行时早就拉起过，`server:init` 先清 `runtimeBooted` 再 `bootRuntime`（broker 幂等），
  否则向导会永远卡在「启动」；写完配置立刻 `forgetServerSpec()`，别按 1 秒前缓存的旧端口等服务就绪。
- **向导要停住**：服务就绪时（`finishBridgeUp`）主窗口还在向导上（首次设置的完成页、重新配置的编辑页）就不切页，等 `server:enter`。
  只看 `onWizardPage()`、不另记标志——托盘「重新配置…」赶上一次没跑完的冷启动时，标志会被清掉、正在填的向导被整页换走。
- **别起第二次启动**：`startBridge` 记着在跑的次数（`bridgeStarts`）。`server:enter`、连接页「返回」碰上还没跑完的启动只回启动页等它；
  被后来一次（向导保存了新配置）顶掉的那次不弹控制台。
- **连接页不重启**：「返回」走 `connection:back`、「继续用这台电脑」/ 填回原地址走 `connection:set`，服务器没换且服务就绪时
  都只切回主页——以前走 `runtime:restart`，本机服务端会被 taskkill 后重拉，正在跑的会话全断。
- **向导期间不巡检**：还没选服务器 / 本机服务端还没设置好时，健康巡检不探、掉线计时清零、长任务轮询停掉，
  不会在人填向导时弹控制台、把托盘标红。
- **向导页自己的防呆**：基础页「继续」先按端口框的现值补探一次（防抖没到点时别拿上一个端口的结论放行）；验证 Claude 凭据期间
  底栏全锁、`saveAndStart` 防重入；公网访问一步只有首次设置（或在完成页点了「开启公网访问」）才默认「临时地址」，
  重新配置按现状预选，一路按主按钮不会被顺手挂上公网。

### 配置写到哪

- 工作空间 `vaultPath`（校验绝对路径、不是整个磁盘、不在系统目录、建得出来写得进去）、`port`、`bindHost`（局域网开关，
  `server-run` 翻译成 `BRIDGE_HOST`）、`usersRoot`（跟着数据根）、令牌 `token`（首次生成，之后保留）。
- Claude 订阅令牌直接写号池 `claudeAccounts` / `claudeActiveAccount`：当前号（向导跳过 Claude 后首启播种的空「默认账号」）没令牌就填进它，
  已在池里就切过去，否则追加并设为当前号。`config.oauthToken` 只在号池还不存在时播种一次，往它里写重配时不生效。
  号池规则只有一份——服务端 `src/set-auth.mjs` 的 `applyClaudeToken`（`npm run set-auth` 同一个）：`server-setup.mjs` 加载时从程序目录
  `app\src\set-auth.mjs` 载入它（先看源码：老版本那种一加载就写配置 / `process.exit` 的纯脚本不载）；只装了客户端或程序目录不全时
  回落到逐行照抄的同口径实现（单测与仓库里的 set-auth 对拍）。向导比 set-auth 多做两件：删 `anthropicApiKey`（二选一）、删 `oauthToken`
  （号池就位后它只剩副作用：服务端启动时设成全局 `CLAUDE_CODE_OAUTH_TOKEN`，顶替号池里「用本机登录」的空令牌号）。
- Anthropic API Key 写 `anthropicApiKey`，`server-run` 作为 `ANTHROPIC_API_KEY` 交给 bridge；父进程环境里的 Claude 凭据一律不往下传。
  Claude Code 的认证顺序里 API key 先于订阅令牌，所以二选一：选订阅令牌会删掉 API Key。
- 不再写已退役的 `relayHost`、空的各家 key、`dimensio\.env`（dimensio 是可选扩展，它的 key 在它自己的设置页里加密保存；
  老安装留下的 `.env` 照旧生效）。

---

## 五、功能扩展（安装包模块化，2026-10）

基础版只有 Claude 与底座；Vertex（Gemini 页 + 媒体）、Codex、dimensio 是离线包（`dist\modules\bridge-module-<id>-<版本>.zip`），
在扩展中心「功能扩展」里装，落 `data\modules\<id>`（升级不碰）。

- 打包：`stage.ps1` 只出基础版（前端干净构建并剔掉扩展 chunk；不带 modules / harness），写 `app\bridge-build.json` 打包号；
  `pack-modules.mjs` 用同一打包号出四个离线包（Media Studio / Codex / Antigravity / dimensio；Antigravity 包不带 agy.exe，要本机自己装好 Antigravity CLI）。
- 装 / 卸只排进 `data\modules\.pending\`，bridge 下次启动换上；打包号对不上拒装 / 不加载。
- 更新：`latest.json` 带 `buildId` 与 `modules`；壳下好主包后，把已装扩展的同版离线包从服务端（`/client/module?id=`）下好放进 `.pending`，
  新主程序首启换上（主程序没装上就先不换）。

---

## 六、更新

- 客户端问它连着的服务端（`/d/<设备令牌>/client/version`）；服务端读发版目录 `client-dist\latest.json`，
  没有自己的发版目录（第三方服务器、本机服务端）就问上游公开发布清单（bridge 仓 `src/runtime/client-release.mjs`）。
- 下载先试清单里的镜像（GitHub Release / OSS），失败再退回服务端；并发分块 + 断点续传（`update-download.cjs`），
  下完校验 SHA-256，用 Inno 覆盖安装（用户守在窗口前点的用 `/SILENT`，露出进度；没人看着的用 `/VERYSILENT`），装前先把本机服务端的 node 树杀干净（再加安装器自带的 `kill-stale.ps1` 双保险）。
- 覆盖安装要么装成，要么回到完整的旧版（`installer/bridge-client.iss`）：
  - 清场后逐个查随包文件有没有被占用，占着就以退出码 7 退出，什么都没动过；
  - 装前给随包的每个文件在 `{app}\.previous` 留一个硬链接（Inno 回滚不还原被覆盖和 `[InstallDelete]` 删掉的文件），装成才删；
    中止、取消、出错由 `DeinitializeSetup` 逐个放回；断电留下的由下次安装先还原，还原不完就不装；
  - `version.json` 是完成标记：快照做好后先删它，`[Files]` 里最后一个才写它。它在就是完整的一版，所以它必须排在最后；
  - 安装期间 `kill-stale.ps1 -GuardPid` 收掉用户又点开的旧壳，免得它锁住 exe 逼安装中止。
  - 回归是 `installer/upgrade.test.mjs`（真编、真装，要 Inno Setup 6），`make-installer.ps1` 出包前自动跑。
- 更新状态落在 `updates\state.json`，只用于展示；「有没有下载 / 安装在跑」只看主进程内存里的标记（`update-gate.cjs` 的 `updateBusy`）。
  启动时 `reconcileInstall` 按 `leftoverState` 对账：上个进程留下的「进行中」一律回到静止状态，已下载的分块保留，再点即续传。
  状态从点下「下载」起就是 `downloading`（含查版本、校验本地主包；手上已有可装的包时保持 `ready`），设置页据此区分「还没开始」与「失败」。
- 装了本机服务端时，安装器把自己留一份到 `data\client-dist`（只留当前这一版）并写 latest.json：连这台本机服务端的其它电脑
  在局域网里也能拿到同版本更新。`make-installer` 把这一版扩展离线包的清单（文件名、sha256、镜像）写进 staging 的
  `installer\modules.json` 随包走，安装器把它并进这份 latest.json 的 `modules`（S10-2），本机服务端由此知道扩展包去哪下、怎么校验。
  安装包是公开发的，这份的镜像只用公开仓库的 GitHub 下载地址（`-ReleaseRepo`，与 `publish-github --repo` 一致），不带 `mirrors.json` 里的对象存储。
- 公开发布：`publish-github.mjs` 除安装包与离线包外再传一份公开版 `latest.json`（镜像只留本仓库的下载地址、去掉中继路径），
  就是服务端上游更新源 `releases/latest/download/latest.json`；`--manifest-only` 只补传它，传前先核对 release 上的安装包与离线包
  （在不在、大小、gh 给得出 digest 时的 sha256、匿名 Range 探测），对不上就不传。

---

## 七、附着形态（attach）：家里主机本尊也用这个壳

`client.json` 的 `server: { kind: 'attach', root }`（老 `role.json` 的 `attachRoot` 自动换算）。壳不带服务端，附着一台已存在的 bridge 工程：

- 配置真相 = `<root>\config.json`；cookie 种植、工作区原生加速、启动页全部复用；设备执行层用那份工程的 `src`。
- 服务生命周期不归壳管（计划任务 / `task-server.vbs` 托管），壳只探活连接，绝不 kill；连不上才代拉一次 `task-server.vbs`。
- 无壳自更新（preload 不暴露 updates 桥）、无设置向导（配置缺失在启动页报错，绝不「重新初始化」生产工程）。
- 托盘追加维护项：重启 bridge 服务 / 重启 Cloudflare 隧道，走 `<root>\admin.ps1`——与手工维护同一只手。
- 安装器：附着形态的电脑本机服务端从没设置过时，升级会收掉误装的服务端组件（`[Code] InitializeWizard`）。

---

## 八、服务控制台：壳原生、零 HTTP 依赖

网页版服务端控制台整页靠 `/api/admin/*`，bridge 一停管理界面就跟着消失。壳自带一份（`desktop/console.html` + `server-process.cjs`）：

- 状态三路事实合并：`admin.ps1 status`（附着形态）+ 壳对端口的 HTTP 探活 + 壳自己的 runtimeState；进程在但 HTTP 不通单列 `unresponsive`。
  `admin.ps1 status` 每次起一个 powershell：同时到的合并成一次、结果记 30 秒（控制台看得见时 8 秒、管理动作后 15 秒内 3 秒、失败 5 秒），
  任何管理动作前后、托盘重启服务就绪后与掉线 / 恢复时作废，控制台「刷新」按钮现查（FR3）；命中缓存时运行时长按经过的时间补上
  （`ageAdminStatus`）；HTTP 探活每次现做。
- 能力按形态分档（`capabilitiesFor`）：`admin.ps1` 在位 = 全功能；本机服务端 = 只有主服务（壳自己 spawn / kill）；附着但没脚本 = 只能代拉。
  越权组合在主进程白名单拒掉。
- 掉线满 45 秒（不是用户自己按的停止、也不是守护正在重启）把控制台请出来；入口：托盘、设置 › 连接与更新、启动页错误态。

---

## 九、本地页面：视觉与语言

- `boot` / `connect` / `server-setup` / `console` 与托盘面板是同一套「墨与象牙」（桌面设置 v5）：令牌复刻自 bridge 前端
  `web/src/desktop/tokens.css` 的 `--dsk-*`（取设置页 `.sd` 的就地覆盖值），共用 `desktop/ink.css` + `ink.js`；
  浅色 / 深色跟随系统，窗口底色（`themeBg()`）与 WCO 窗控配色按深浅色同步，不闪白。零外部依赖、零网络请求。
- 文案：中文原文即键，字典在 `page-i18n.js`（页面）与 `i18n-en.cjs`（主进程），`page-i18n.test.cjs` / `i18n.test.cjs` 把关
  每个键都有英文、占位符一致、页面里没有漏包的中文。服务端原样返回的中文提示（公网访问等）按模板在页面里翻。
- 设计验收：`node build\serve-desktop.mjs` → `http://127.0.0.1:8124/server-setup.html?demo=done&still=1&theme=dark`。

---

## 十、目录

```
client/
├─ desktop/    Electron 壳（main.cjs）、preload 能力桥、设备服务、权限策略、更新器、本地页面与共用视觉
├─ agent/      本机服务端：server-setup.mjs（初始化，向导与命令行共用）、server-run.mjs（起服务）、client-config.mjs（目录约定）
├─ build/      打包管线（stage → pack-modules → make-installer → publish-github / publish-mirror）
├─ installer/  Inno Setup 脚本
├─ tools/      rc.mjs：主机侧命令行驱动已登记的设备
└─ docs/       本机服务端手册（server-guide.md）等
```
