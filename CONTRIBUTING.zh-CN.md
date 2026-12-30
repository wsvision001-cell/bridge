# 参与贡献

> 发行前端现状：完整的玻璃、动画、字体、壁纸和 Codex 页面就在源码树里——`web/src/visuals/`、`web/public/chatgpt/` 与桌面的 `client/desktop/visuals/`——代码直接 import（Vite 打包时带内容哈希）。这些发行文件的精确哈希记录在 `scripts/public/visual-assets.json`；私有服务端钩子、凭据与内部资料不在树里。视觉只有一套：不要把这些资源精简掉，也不要另加简化替身。

[English](CONTRIBUTING.md) · **简体中文**

谢谢你愿意帮忙。本项目以 Apache-2.0 授权；提交拉取请求即表示你同意这份贡献按同一许可发布（Apache-2.0 第 5 条），不需要另签 CLA。

大一点的改动（新功能、换依赖、动数据格式或多用户模型）请先开 issue 说一下想法，免得白做。代码注释以中文为主，用英文也可以。

## 仓库结构

| 路径 | 是什么 |
|---|---|
| `src/` | 服务端（Node.js ≥ 22.6，ESM，无构建步骤）。`agents/` 各 agent 的驱动，`routes/` HTTP 接口，`runtime/` 运行时子系统，`config/` 配置与版本号，`modules/` 功能扩展的发现与加载，`mcp/` 给 agent 的工具 |
| `web/` | 前端（Svelte 5 + Vite）。手机 App、浏览器、桌面客户端加载的都是它 |
| `harness/` | dimensio：多模型 agent 工作台（TypeScript，由 Node 直接运行），自带 `web/` |
| `modules/` | 可选的功能扩展，每个带 `bridge-module.json` 清单：`codex`、`agy`（Antigravity）、`dimensio`（把 harness 接进服务端）、`studio`（Media Studio：图像 / 视频 / 语音 / 音乐生成） |
| `android/` | 安卓 App（WebView 外壳 + 原生部分，Gradle） |
| `client/` | Windows 桌面客户端：`desktop/`（Electron 外壳）、`agent/`（本机服务端的配置与启动）、`installer/`（Inno Setup）、`build/`（出包脚本） |
| `scripts/server/` | Linux / Windows 的安装、更新、搬家脚本 |
| `scripts/public/` | 素材闸门与泄漏扫描（CI 与 pre-commit 用） |
| `scripts/git-hooks/` | git 钩子（`commit-msg` 扫提交说明；`pre-commit` 查旧设置页的改动有没有同步到新设置页） |
| `docker/`、`Dockerfile`、`docker-compose.yml` | 容器部署 |
| `docs/` | 公开文档：各平台部署、把服务端搬到新机器、架构与多用户约束、合规与外联说明。内部的设计草稿与交接文档不放这里 |

版本号只有一个来源：`src/config/versions.mjs`（安卓构建也从这里读）。拉取请求里不用改版本号，发版时由维护者改。

## 跑起来

完整的安装步骤见 [README.zh-CN.md](README.zh-CN.md)「不用 Docker 直接装」。开发时请用**隔离的实例**，别碰你正在用的那台：

```bash
npm ci && npm --prefix web ci
npm --prefix harness ci && npm --prefix harness/web ci   # 只在要动 dimensio 时需要
# 隔离的开发实例：只听本机回环、不要访问令牌、单独的端口，数据根和工作区都指到临时目录
PORT=8788 BRIDGE_NO_AUTH=1 BRIDGE_DATA_ROOT=/tmp/bridge-dev VAULT_PATH=/tmp/bridge-dev/vault npm start
```

- `BRIDGE_NO_AUTH=1` 会关掉访问令牌。这样的实例永远只监听 127.0.0.1，并且必须用 `PORT` 显式指定端口、不能是 8787（正式服的默认端口），否则拒绝启动。别给它接隧道。
- `BRIDGE_MODULES_SKIP=all`（或只列几个，如 `codex,studio`）在满配仓库里模拟只装了基础版。
- 前端开发：`npm --prefix web run dev`（Vite 在 5173 端口）。它的开发代理把 `/api` 等请求转到 `http://127.0.0.1:8788`，也就是上面那个实例；后端换了端口的，启动 Vite 时设 `BRIDGE_API=http://127.0.0.1:<端口>`。被代理的后端应当是 `BRIDGE_NO_AUTH=1` 的回环实例，不然每个请求都要带令牌。
- 验证构建时把产物写到别处（`npx vite build --outDir <临时目录>`，在 `web/` 下执行），别覆盖正在服务的 `public/app/`。

## 测试

在干净的环境变量里跑：你的 shell 若设了 `ANTHROPIC_BASE_URL`、`CLAUDE_CODE_OAUTH_TOKEN` 之类，先去掉，免得测试拿到真凭据或连到别处。

```bash
# 服务端与扩展（扩展的测试要先装解析钩子；Windows 上用 Git Bash）
env -u ANTHROPIC_BASE_URL BRIDGE_CLAUDE_IN_CHROME=0 \
  node --import ./src/modules/register.mjs --test $(find src modules -name "*.test.mjs" -not -path "*/node_modules/*")
# dimensio
npm --prefix harness test
# 桌面客户端
node --test client/desktop/*.test.cjs client/agent/*.test.mjs client/build/*.test.mjs
# 素材闸门自测
node --test scripts/public/asset-gate.test.mjs
```

改了界面文字的，再跑一次 `node web/scripts/i18n-check.mjs <改过的文件>`（见下）。

## 界面文字与多语言

- 前端（`web/src`、`harness/web/src`）的界面文字一律写成 `t('中文原文')`，英文写进对应的分区字典（`web/src/i18n/en/` 下的 `.js`，
  dimensio 是 `harness/web/src/i18n/en/` 下的 `.ts`）；服务端发来的文案在显示处包 `tr()`。
- 写法见 `web/src/i18n/GUIDE.md`，术语与文风见同目录的 `GLOSSARY.md`。
- `node web/scripts/i18n-check.mjs <改过的文件>` 的 LEFTOVER / MISSING / SHADOW 必须为 0。局部变量别叫 `t`（会遮住翻译函数）。
- 桌面客户端的页面与主进程文案也是中文原文 + 英文字典（`client/desktop/i18n-en.cjs`、`page-i18n.js`）。

## 功能扩展（modules/）

- 扩展代码引用核心一律写 `@bridge/core/<src 下的相对路径>`，不要写 `../../src/…`：装在数据目录时相对路径走不通。
- 核心不许静态 import 扩展的代码；要用就经注册表（`getModule(id)` 等，约定见 `src/modules/registry.mjs` 顶部）。没装的扩展只是不可用，核心照常起。
- 前端同理：扩展的页面经 `web/src/modules/pages.js` 懒加载，不许被核心静态 import。构建产出的 `bridge-modules.json` 里 `leaks` 必须为空。
- 扩展另起 node 子进程时带上 `--import <核心解析钩子>`（`src/modules/core-resolve.mjs` 导出 `CORE_REGISTER_URL`）。

## 第三方素材与依赖（素材闸门）

公开仓只放能公开的东西。**不要提交**：

- 专有字体，或许可不明的字体；
- 从别的产品抓取、照搬的页面、样式、图标、动画帧、着色器、截图；
- Apple、Figma 等设计套件里的素材；
- 来历不明的照片和插画。

能提交的：你自己做的；许可允许再分发的开源素材，字体须是 OFL 等开源许可。新增任何第三方文件或依赖，都要在
`THIRD_PARTY_NOTICES.md` 里记一条（名称、来源、许可）。依赖只用 MIT、Apache-2.0、BSD、ISC 一类宽松许可；其他许可（GPL、LGPL、
非商用、无许可……）先开 issue 讨论。

提交前跑一次闸门（CI 也会跑 `--git` 版本）：

```bash
node scripts/public/asset-gate.mjs
git config core.hooksPath scripts/git-hooks   # 启用 commit-msg 钩子：提交说明也过泄漏扫描
```

闸门检查：保留路径（只给开发用的页面目录）、已知第三方文件的内容哈希、字体的许可字段、代码里的「照搬」标记，
以及泄漏（个人目录路径、个人邮箱、手机号、隧道与账号 id、密钥形状）。命中就失败，按报告改掉再提交。

## 私有 overlay

部署方可以另配一个**不进本仓库**的 overlay 目录（环境变量 `BRIDGE_OVERLAY_DIR`，或 `config.json` 的 `overlayDir`），
放少量自己的服务端钩子（例如私有接口）。它不带任何前端资源：视觉资源都在源码树里（见上）。实现见 `src/runtime/overlay-hooks.mjs`。

写代码时的规矩：

- **没有 overlay 时一切照常**：公开构建就是完整可用的产品，overlay 只补私有的服务端接口。
- 服务端钩子由调用方按名字取（`overlayHook(name)`），钩子文件不 import 核心模块，要用的东西由调用方当参数传进去。
- 不要把 overlay 里的文件拷进仓库，也不要在代码里写死某个部署的 overlay 路径。

## Claude Code 与各服务的条款

- bridge 经官方 Claude Agent SDK 运行 Claude Code。**不要**写自己发请求、拿订阅（OAuth）令牌直连 Anthropic 接口的代码
  （探针、`/api/oauth/*` 之类），也不要在任何请求里自称 Claude Code（系统提示里的身份句、订阅令牌专用的 beta 头）——闸门遇到这两样会直接失败。
  额度与用量只来自 Claude Code 自己的流量：SDK 的限额事件、每轮结束时的 usage，以及 Claude Code 自己那些请求的响应头里的额度信息。
  API Key 可以直连（例如列一次模型来验证 key）。
- 可选的号池换号代理（`src/runtime/claude-upstream.mjs`，默认关）就是这条界线：它只转发 Claude Code 自己发出的请求——
  可以从号池换上另一个号的凭据，额度被拒或令牌失效（429 / 401）时用新号原样重发同一个请求，也只读这些响应头里的额度。
  它不另发自己的请求，不改请求体，不加身份句或 beta 头。改它或写类似的东西，都不能越过这几条。
- 不要把 Claude Code / SDK 的二进制放进仓库或安装包，也不要改它们；运行组件在用户机器上从官方源获取。
- 功能起名不用「Claude Code」，只在如实描述时出现。服务的名称和标志只用来标识对应的服务。
- 使用者要自行遵守所用服务的条款；涉及凭据怎么用的功能，请在拉取请求里写清楚它会怎样使用凭据。

## 多用户与以后的团队功能：现在就要守的约束

现在的模型是「一个身份 = 一个目录 = 一把 owner 键（`admin` 或 `u:<账号 id>`）」。以后要做组、共享空间、角色，所以新代码别把下面这些假设写得更死。
完整说明与数据布局见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)「贡献者必须遵守的约束」一节，以那里为准；入口函数大多在
`src/runtime/principal.mjs` 与 `src/runtime/run-as.mjs`。

1. 区分「谁做的」（`ctx.actor`）和「数据归谁」（`ctx.scope`）；新代码不要再用 `ctx.key` 同时表示两者。
2. owner 键只经 `ownerKey` / `parseOwnerKey` 生成和解析，用不可变的账号 id 做键（登录名可以改），不要手工拼或拆 `u:<名字>`。
3. 管理权限按能力判断（`can(ctx, …)`），不要再新增 `kind === 'admin'` 一类的分支。
4. 成员、角色、额度这类数据只放 `_system/`，由服务进程独占；用户工作区里的 `.bridge/` 只放属主可以随便改的数据。
5. 路径边界只经 `allowedRoots(ctx)` 判断，不要在各处各写一套「是不是在 cwd 下」；`_` 开头的目录名保留给系统。
6. 终端、无头浏览器这类按目录复用的池子，要按（属主, 路径）区分，不能只按路径。
7. 新增的子进程经 `spawnFor(ctx, …)` 起，凭据经 `credentialFor(actor, scope)` 取，不要在新代码里直接读全局的激活号令牌。
8. 权限审批的持久化只落到会话或个人一层，不写进仓库里的文件。
9. 持久化的会话引用写成（属主, sessionId）。
10. 数据布局变化要带迁移，并且对已有部署零破坏、可回退。
11. 管理员代他人操作、查看他人数据、改额度或档位，都要留审计记录；审计与用量事件只记元数据，不记对话内容和凭据。
12. 不再新增全局的 JSON 台账；新的身份、组、权限数据放进同一个模块，接口按以后能换成数据库来设计。

具体入口（详见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)）：

- `src/runtime/principal.mjs`：`ownerKey` / `parseOwnerKey`（`identity.mjs` 同名转出）、`actorOf` / `scopeOf`、`can`、
  `allowedRoots` / `fenceViolation`、`poolRef`、`sessionRef`。
- `src/runtime/run-as.mjs`：`spawnFor` / `spawnOptionsFor`、`credentialFor`。
- `src/runtime/layout.mjs`：`MIGRATIONS` / `migrateLayout`。迁移由 `src/runtime/layout-boot.mjs` 在 import 阶段跑（早于各数据模块载入）；
  `config.json` 在那之前已被 `config/index.mjs` 读进内存，所以迁移步骤不能改 import 时已载入内存的 `config.json` 键——
  这类改动交给持有那个键的模块在初始化时做。
- `src/runtime/audit-log.mjs`：`appendAudit`、`noteTurnUsage`。审计 meta 只收 `SAFE_META` 里的键：管理接口新增可改字段时，
  同步加进 `SAFE_META`，否则审计里只剩动作名；邀请码这类本身就是凭据的值只留哈希前缀。用量事件写 `billedTo`（按人分摊按它汇总，
  不按 scope），每轮花费用这一轮的增量（不要用会话累计的 `total_cost_usd`）。「查看他人数据」在授权通过、数据交出之后再记。
- `src/runtime/session-visibility.mjs`：会话可见性是授权数据，只放 `_system/`，不进 `.bridge/`。
- 按目录复用的池子（终端、无头浏览器）要提供按属主收的入口（删号、停用、降档时调，例如 `killTermsOf` / `closeBrowsersOf`）；
  不是主机身份的浏览器不挂进桌面客户端的浏览器分区。
- 服务端替成员目录跑 git 一律经 `src/runtime/member-boundary.mjs` 的 `gitInvocation`（关掉仓库配置里能执行命令的几项、
  剔掉凭据环境）；没有命令行的身份不许往任何一段叫 `.git` 的路径写（agent 侧 `gitInternalsViolation`，文件接口侧 `protectedTarget`）。

## 不要提交的东西

- `config.json`、`.env`，以及任何令牌、密钥、口令（订阅令牌、API Key、隧道令牌、签名密钥库 `*.jks` / `signing.properties`）；
- 运行时数据：数据根里的状态文件、上传、生成的媒体、日志、崩溃转储、堆快照（大多已在 `.gitignore` 里）；
- 个人信息：本机用户目录路径、个人邮箱、手机号、自己的隧道 / 账号 id、私有域名；
- overlay 的内容、专有素材、抓取的页面；
- 构建产物：`web/dist/`、`public/app/`、`*.apk`、`client/dist/`；
- 只对你自己有用的 agent 规则：写进 `CLAUDE.local.md`（不提交），不要改公开的 `AGENTS.md`。

提交身份建议用 GitHub 的 noreply 邮箱，免得真实邮箱进公开历史。

## 拉取请求

- 一次只做一件事，说明改了什么、为什么；附上跑过的测试，界面改动附截图（中英文界面都看一眼）。
- CI 必须通过（素材闸门与泄漏扫描）。
- 动了数据格式或配置的，写明对已有部署怎么迁移、怎么回退。
