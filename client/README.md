# bridge-client（Bridge 桌面客户端）

一个 Windows 安装包，装出 bridge 的**桌面客户端**；可选再带一套**本机服务端**。

- **Claude 跑在服务器上**（VPS，或这台电脑自己）。桌面客户端是「瘦客户端」：窗口里是服务器的网页，
  这台电脑登录后自动登记成你的一台**设备**——服务器上的 agent 在你允许时能看屏幕、操作程序、跑命令、读写文件、
  用内置浏览器，全部走一条出站的设备通道（不开任何入站端口）。
- 可选组件「本机服务端」：这台电脑自己就是 bridge 服务器（完整的 bridge + 便携 Node），手机和别的电脑连过来。
  安装默认就带上它——公开渠道只发这个安装包，第一次接触 bridge 的人手里多半没有服务器。

设计与取舍见 [ARCHITECTURE.md](ARCHITECTURE.md)；本机服务端怎么用见 [docs/server-guide.md](docs/server-guide.md)。
这份只讲怎么出包、怎么跑起来。

> 2026-10-21 之前的「家里主机 + 中继 + 配对码 + 成为客户端 / 成为服务端二选一」整套已下线：
> 中继并进了服务端（设备通道、客户端更新分发），老安装升级后第一次打开会请你填服务器地址并登录一次。
> 旧文档见 git 历史。

---

## 一、出安装包（在能访问 bridge 仓库的机器上）

```powershell
powershell -File build\stage.ps1            # 组装程序目录（前端干净构建；-Rebuild 顺便重建 harness 前端）
node build\pack-modules.mjs                 # 三个功能扩展离线包（Vertex / Codex / dimensio）→ dist\modules\，与基础版同一打包号
powershell -File build\make-installer.ps1   # 打成单个 exe，写 dist\latest.json（并入离线包清单与镜像地址）
node build\publish-github.mjs               # 发到公开仓库的 GitHub Release（安装包 + 离线包 + 公开版 latest.json），传完匿名试拉
                                            # 只补传公开版 latest.json（服务端的上游更新源）：加 --manifest-only
                                            #   （传前核对 release 上的资产和本地清单一致，不一致拒传）
```

产物：`dist\bridge-client-setup-<版本>.exe` 与 `dist\latest.json`。需要 Inno Setup 6：`winget install JRSoftware.InnoSetup`。

`make-installer.ps1 -OutDir <别处>` 只验证能不能出包、不发版（`dist\latest.json` 不动）。

### 客户端更新怎么到用户手里

桌面客户端「检查更新」问的是**它连着的那台服务端**（设备令牌：`/d/<令牌>/client/version`）。服务端读自己的发版目录
`client-dist\latest.json`（维护者的正式服 `config.clientDist` 指向这里的 `dist\`）；第三方服务器和本机服务端没有自己的发版目录，
就去问上游的公开发布清单（GitHub 开源库 `Wode44398/bridge` 的 latest.json，11-24 前在 `claude-bridge-releases`；见 bridge 仓 `src/runtime/client-release.mjs`）。

下载时**先试清单里的镜像，再退回服务端**：把同一个 exe 放到客户端能直连的地方（GitHub Release、对象存储），
在 `build\mirrors.json` 登记（`{file}` `{version}` `{sha256}` 三个占位符），出包时写进 latest.json：

```json
{ "mirrors": ["https://github.com/<owner>/<repo>/releases/download/v{version}/{file}"] }
```

镜像不需要被信任：清单与 sha256 走带设备令牌的服务端，客户端下完一定校验，长度或内容不符就换源。
阿里云 OSS 镜像用 `build\publish-mirror.mjs` 上传（`--check` 只验匿名下载、`--dry-run` 只看路径），密钥放
`build\mirror-secret.json`（已 gitignore）或同名环境变量，**不进仓库**。

---

## 二、装到电脑上

1. 双击安装包（**不需要管理员权限**），装到 `%LOCALAPPDATA%\Programs\bridge-client`。安装类型：
   - **桌面客户端 + 本机服务端**（默认）：这台电脑自己能当服务器，也照样能连别处的服务器；
   - **仅桌面客户端**：已有 VPS 或别处的 bridge 服务器，这台电脑只作为设备接入。
   升级时沿用上一次的选择。
2. 第一次打开是「连接 bridge」页：
   - **连接我的服务器**：填地址（公网用 https；局域网 IP、localhost 用 http——不写协议会按主机名自动补），
     连上后在网页里登录，这台电脑自动登记成设备；
   - **用这台电脑当服务器**（装了本机服务端才有）：进设置向导，见 [docs/server-guide.md](docs/server-guide.md)；
   - 装成了「仅桌面客户端」又想自己当服务器：页底「还没有服务器？」——重新运行安装包选第一项，设置不丢。
3. 之后换服务器：托盘「换服务器…」。

---

## 三、日常

- 托盘：显示窗口、重新连接 / 重新启动本机服务端、换服务器；本机服务端的访问信息、重新配置、工作空间与数据目录；
  这台电脑的 agent 权限（关闭 / 观察 / 控制）、设备通道状态、任务提醒开关。
- 设置 →「软件更新」「服务器连接」与「服务器 › 运行状况」：服务器地址、软件更新（下载、校验 SHA-256、静默覆盖安装并重启）、bridge 服务进程、
  本机服务端访问信息。
- 急停：`Ctrl+Alt+Shift+F11`（agent 正在用这台电脑时，屏幕顶部状态条上也有「立即停止」）。
- 主机侧命令行驱动设备（不在 bridge 会话里的 agent 用）：`node tools\rc.mjs devices | <设备> <op> …`。

## macOS 客户端

只有瘦客户端：窗口里是你的 bridge 服务端（局域网里别的机器 / VPS）的网页，这台 Mac 登记成一台设备。
包里没有服务端、没有 agent 运行时、没有便携 Node；所有模型请求都只从服务端发出，Mac 上的程序不直连任何模型或媒体接口。
这一期的设备能力是内置浏览器与终端；看屏幕、键鼠控制还没做。

**前提**：Apple Silicon（arm64）、macOS 15 或更新；构建机同样是这台 Mac，只用系统自带的工具（bash、curl、ditto、codesign、sips、iconutil 等），
不需要 Node、npm、Homebrew、Xcode。构建要联网下两个文件：Electron（约 120 MB）和 node-pty（约 15 MB）。

```bash
bash client/build/stage-mac.sh                              # 出 client/dist/mac/Bridge.app（临时签名）
BRIDGE_MAC_ZIP=1 bash client/build/stage-mac.sh             # 同上，再打一个 zip（ditto 打的，保留签名）
bash client/build/make-signing-cert-mac.sh                  # 可选，只做一次：在登录钥匙串建一张固定的自签名证书，要在 Mac 终端里手动运行
BRIDGE_MAC_SIGN_IDENTITY="Bridge Local Signing" bash client/build/stage-mac.sh   # 用那张证书签
```

只靠 `git archive` 拷到 Mac 上构建也行：脚本要 `client/`、`src/`（设备运行时的 28 个源文件与版本号）和根 `package-lock.json`；
没有 `.git` 时用 `BRIDGE_COMMIT=<提交号>` 补上写进 `version.json` 的提交号。

环境变量（都可选）：

| 变量 | 作用 |
|---|---|
| `BRIDGE_ELECTRON_ZIP` | 已下好的 `electron-v<版本>-darwin-arm64.zip`；下不动时在别处下好再拷来，照样校验 SHA-256 |
| `BRIDGE_ELECTRON_MIRROR` | Electron 镜像根（目录结构同官方发行页），默认 GitHub Releases |
| `BRIDGE_NODE_PTY_TGZ` | 已下好的 node-pty npm 包；按根 `package-lock.json` 里的 integrity 校验 |
| `BRIDGE_NPM_REGISTRY` | npm 源，默认 `https://registry.npmjs.org` |
| `BRIDGE_MAC_SIGN_IDENTITY` | 签名身份；不设 = 临时签名（ad-hoc） |
| `BRIDGE_MAC_OUT` / `BRIDGE_MAC_CACHE` | 产物目录（默认 `client/dist/mac`）/ 下载缓存（默认 `client/build/.cache`） |

产物：`client/dist/mac/Bridge.app`（约 300 MB，大头是 Electron 框架）。Electron 版本只认 `build/fetch-electron.ps1` 里的那一个，
SHA-256 钉在 `build/mac-electron.sha256`，升级 Electron 时一起改。脚本重复运行是安全的：下载有缓存，出错时上一次的产物不动；
落位前在半成品目录里做全部检查（过了才替换旧产物）：包里没有服务端、agent 运行时、便携 Node、`node_modules`，设备运行时清单没有混进服务端 / agent / 模型驱动文件，
`plutil -lint` 与 `codesign --verify --deep --strict`（签名完整性，必须过）；自签名证书的信任链只给一句说明，不算失败。签名失败时会原样打出 codesign 的报错。

**第一次打开（自用，没有 Apple 开发者账号）**：包没有公证，Gatekeeper 会拦。把 `Bridge.app` 拖进「应用程序」，然后：

1. 双击打开，系统提示「无法验证开发者」时点「完成」；
2. 打开「系统设置 → 隐私与安全性」，拉到底，点 Bridge 旁边的「仍要打开」，再输一次登录密码；
3. 或者在终端里一条命令去掉隔离标记：`xattr -dr com.apple.quarantine /Applications/Bridge.app`（自己构建的包通常本来就没有这个标记）。

之后和普通应用一样用。用自签名证书签的包，升级时覆盖安装后「本地网络」「麦克风」的授权还在，也支持客户端内一键更新；临时签名每次构建身份都变，授权要重新给，且出于安全校验要求不能一键替换（会退回手动替换）。

### 发布新版（macOS）

客户端一键更新默认优先查询 GitHub Releases，仅在 GitHub 请求失败（网络错误、超时、5xx、403/429 限流）时回退到所连服务端的 `/client/mac/version`。

- **资产命名约定**：打包好的 zip 必须命名为 `Bridge-mac-arm64-<版本>.zip`（版本号形如 `2026.11.29.1530`，与包内 `Contents/Resources/version.json` 一致）；
- **发布位置**：上传到配置仓库的任意 GitHub Release（包括 prerelease 预发布，跳过 draft 草稿），无需额外写清单文件；
- **校验码**：GitHub 会自动为 Release 资产生成 `digest`（`sha256:...`），客户端下载后逐字节校验并校验证书签名一致性（要求使用固定签名证书，非临时签名）；
- **更新源配置**：仓库名配置在 `client/desktop/platform/mac-update-source.json` 的 `githubRepo` 字段；置为空字符串即关闭 GitHub 来源，仅走服务端插件。

已知限制：

- 仅用固定证书签名的 `Bridge.app` 且位于可写目录（非 App Translocation / 只读卷）时支持一键替换，其余情况自动退回手动替换；
- 不公证、不开 hardened runtime；
- 只支持 arm64，不出 Intel 包；
- 这一期没有屏幕、键鼠控制，也就不申请「屏幕录制」「辅助功能」权限；
- 设备运行时来自服务端源码里的一小批零依赖文件，清单在 `build/mac-device-runtime.txt`（`node build/mac-device-runtime.mjs` 重新生成，
  `build/*.test.mjs` 会核对清单没过期）；清单里的 `runtime/claude-browser.mjs` 是浏览器实例池，不是 Claude Code。

日志：`~/Library/Application Support/bridge-client/data/logs/desktop.log`；一键更新替换日志：`~/Library/Application Support/bridge-client/native-profile/logs/update.log`。

## 排障

| 症状 | 多半是 |
|---|---|
| 连接页说「地址不对」 | 公网地址必须 https；http 只允许本机或局域网 |
| 「连不上 …」 | 服务器没开、地址填错，或公司网络拦了；先在浏览器里打开同一个地址试试 |
| 窗口停在启动页报错 | 点「重试」；本机服务端的点「服务控制台」看日志，端口被占就「修改设置」换端口 |
| 设备通道一直「正在接入…」 | 还没在网页里登录；或托盘里 agent 权限是「关闭」 |
| 检查更新说「没有新版」但官网有 | 连着的服务端的发版目录比官网旧；本机服务端会自动问上游，第三方服务器请其管理员更新 |

日志：`%LOCALAPPDATA%\bridge-client\data\logs\desktop.log`（主进程、渲染端报错、本机服务端输出都在这里，令牌打码）。

## 目录

```
client/
├─ desktop/    Electron 壳：主进程、preload 能力桥、设备服务（device-agent）、本地页面
│              （boot 启动页 / connect 连接页 / server-setup 本机服务端设置向导 / console 服务控制台 / 托盘面板；
│               共用视觉 ink.css + ink.js，字典 page-i18n.js）
├─ agent/      本机服务端的 Node 侧：server-setup.mjs（向导与命令行共用的初始化）、server-run.mjs（起服务）
├─ build/      打包管线：stage / pack-modules / make-installer / publish-github / publish-mirror；macOS：stage-mac.sh / make-signing-cert-mac.sh
├─ installer/  Inno Setup 脚本（安装类型、组件、装前清场、卸载时可选删数据）
├─ tools/      主机侧小工具（rc.mjs：命令行驱动已登记的设备）
├─ docs/       本机服务端手册等
└─ dist/       产物（不入库）
```
