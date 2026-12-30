# claude-bridge：给编码 agent 的指令

> 发行前端现状：完整的玻璃、动画、字体、壁纸和 Codex 页面就在源码树里——`web/src/visuals/`、`web/public/chatgpt/` 与桌面的 `client/desktop/visuals/`——代码直接 import（Vite 打包时带内容哈希）。这些发行文件的精确哈希记录在 `scripts/public/visual-assets.json`；私有服务端钩子、凭据与内部资料不在树里。视觉只有一套：不要把这些资源精简掉，也不要另加简化替身。

> For coding agents (Claude Code, Codex and others). Human contributors: see [CONTRIBUTING.md](CONTRIBUTING.md). The rules are the same.

本仓库是 claude-bridge：自托管的 AI agent 工作台，服务端跑 Claude Code（以及可选的 Codex、Antigravity、dimensio 与 Media Studio），手机 App、桌面客户端、
浏览器连上来用。完整的贡献规则见 [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)；这里只写热路径上的铁律。系统怎么工作以代码为准，
手写的描述跟不上重构。

## 动手前

- 先看清改动落在哪一层：`src/`（服务端）、`web/`（前端）、`harness/`（dimensio）、`modules/<id>/`（可选扩展）、`android/`、`client/`（Windows 桌面客户端）。
- 不碰正在用的实例：别重启、别结束别人的进程、别往正在服务的 `public/app/` 里构建。验证一律起**隔离实例**——
  `PORT` 显式给一个不常用的端口，`BRIDGE_DATA_ROOT`、`VAULT_PATH` 指到临时目录；前端构建用 `--outDir <临时目录>`。
- 自己起的长命进程（服务端、dev server、浏览器）用完必须收掉，脚本里用 try/finally 和超时兜底。

## 测试

在干净的环境变量里跑（去掉 `ANTHROPIC_BASE_URL`、`CLAUDE_CODE_OAUTH_TOKEN` 一类）：

```bash
env -u ANTHROPIC_BASE_URL BRIDGE_CLAUDE_IN_CHROME=0 \
  node --import ./src/modules/register.mjs --test $(find src modules -name "*.test.mjs" -not -path "*/node_modules/*")
npm --prefix harness test
node --test client/desktop/*.test.cjs client/agent/*.test.mjs client/build/*.test.mjs
node scripts/public/asset-gate.mjs
```

改了什么就跑对应的那部分；声称「通过」前要真跑过。

## 铁律

- **代码结构**：入口文件只做导出或编排，实现放在同名目录下；新功能放进对应模块，不往入口文件和编排函数里加参数、加分支。注释只写原因，不写日期和版本号。
- **界面文字**：前端一律 `t('中文原文')`，英文进 `web/src/i18n/en/`（dimensio：`harness/web/src/i18n/en/`）；服务端文案在显示处包 `tr()`。
  改完 `node web/scripts/i18n-check.mjs <改过的文件>` 必须全 0。局部变量别叫 `t`。
- **扩展边界**：扩展引核心写 `@bridge/core/<src 下路径>`；核心不许静态 import 扩展（服务端经注册表，前端经 `web/src/modules/pages.js` 懒加载）。
- **第三方内容**：不要提交专有字体、抓取或照搬的页面 / 图标 / 动画帧 / 着色器、设计套件素材、来历不明的图片。新依赖只用 MIT、Apache-2.0、
  BSD、ISC 一类许可，并在 `THIRD_PARTY_NOTICES.md` 记一条。提交前跑 `node scripts/public/asset-gate.mjs`。
- **overlay**：仓库外的 overlay 目录只放部署方自己的服务端钩子（`overlayHook(name)`），代码必须在没有 overlay 时完整可用。
  前端视觉资源不经 overlay，直接放 `web/src/visuals/` 由组件 import。不要把 overlay 的文件拷进仓库。
- **不冒充 Claude Code**：不写拿订阅令牌自己发请求直连 Anthropic 接口的代码（探针、`/api/oauth/*` 之类），不在请求里用 Claude Code 的
  身份句或订阅令牌专用的 beta 头。用量与额度只来自 Claude Code 自己的流量（SDK 的限额事件、每轮 usage、它那些请求的响应头）。
  API Key 可以直连。可选的换号代理 `src/runtime/claude-upstream.mjs` 就是界线：只转发 CLI 自己的请求，可以换上号池凭据、
  429 / 401 时原样重发同一个请求、读这些响应头；不另发请求、不改请求体、不加身份句或 beta 头。
- **多用户约束**：区分 `ctx.actor` 与 `ctx.scope`；owner 键只经 `ownerKey` / `parseOwnerKey`（`src/runtime/principal.mjs`）、用不可变账号 id；
  权限用 `can(ctx, …)`，不加 `kind === 'admin'` 分支；路径边界走 `allowedRoots(ctx)`；新子进程经 `spawnFor`、凭据经 `credentialFor`
  （`src/runtime/run-as.mjs`）；成员 / 角色 / 额度数据只放 `_system/`；按目录复用的池子按（属主, 路径）键控。
  全文以 `docs/ARCHITECTURE.md` 第 3 节为准。
- **数据迁移**：动数据格式或配置，必须对已有部署零破坏、可回退，并写清迁移步骤。
- **不提交**：`config.json`、`.env`、任何令牌 / 密钥 / 签名文件、运行时数据、日志、构建产物、个人路径与邮箱、overlay 内容。
  只对自己有用的规则写进 `CLAUDE.local.md`（不提交）。
- **文件格式**：保持原有换行与编码；含中文的 `.ps1` 用 UTF-8 带 BOM（Windows PowerShell 5.1 才读得对）。
- **版本号**：`src/config/versions.mjs` 是唯一来源，拉取请求里不改，发版时由维护者改。

## 语言

用使用者的语言回答。代码注释以中文为主，英文也可以。
