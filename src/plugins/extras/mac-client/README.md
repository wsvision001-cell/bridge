# Mac 客户端适配（mac-client）

给 macOS 瘦客户端用的服务端插件。装在数据根的 `plugins/mac-client/`，服务端升级不会动它；核心代码一行不改。

## 做什么

1. **路径对照表**：同一个共享文件夹在服务端（`D:\work`、`\\nas\share`）和 Mac 上（`/Volumes/share`）的两种写法。
   - 给各 agent（Claude、dimensio、Antigravity、Codex）一个只读工具 `translate_path`（Claude 看到 `mcp__mac-client__translate_path`）：
     不给 path 列出能用的规则；给 path 就换算，方向自动判断，换不出来明确回「没有对应」。
   - 规则：盘符、UNC 主机名与共享名都不分大小写，正反斜杠都认，末尾分隔符无所谓，整段匹配（`D:\work2` 不算 `D:\work` 的子目录），
     最长前缀优先，`..` 退不出根；Mac 一侧也不分大小写（macOS 默认卷与 SMB 共享都不分）；中文、空格原样保留。
   - 换到 Windows 一侧时，前缀后面的每一段都要是 Windows 上的合法名字：带 `\`、`:` 等非法字符、`.` / `..`、设备名（`CON`、`NUL`、`COM1`…）、
     末尾是点或空格的一律拒绝（`/Volumes/X/..\..\secret` 这种不会被拼成服务端路径）；换到 Mac 一侧时段里不能有 `/` 或 NUL。
     拼好之后再按目标系统的规则规范化一遍，确认仍在规则的前缀里面，不在就拒绝。
   - `\\?\` 只认后面跟盘符或 `UNC\` 的；UNC 共享名是 `.` / `..` 的不认。`//` 开头的路径：`to=server` 时、或按 Mac 写法能对上某条规则时
     当 Mac 路径，否则当 UNC。
   - 工具显式给了 `device` 时只在你自己的 Mac 设备里找，Windows 设备不算。
2. **macOS 提示**：Claude 这一轮用到的设备是 Mac 时，在系统提示末尾加几行（zsh、路径写法、没有桌面操控、能用的对照规则）。不是 Mac 一字不加。
3. **Mac 包下载**：管理员把 zip / dmg 放进包目录，插件给出版本信息与下载（要登录或设备令牌，防穿越，按 Range 流式发）。

## 安装

1. 把本目录打成 zip（清单在包根），在 设置 › 扩展 › 功能扩展 › 添加 › 上传 zip；或者直接把目录拷到 `<数据根>/plugins/mac-client/` 后重启服务端。
2. 插件详情里填设置：
   - **路径对照表**：每行一条，`服务端路径` + `Mac 上的路径`，`设备` 留空 = 所有 Mac；只对某一台生效就填它的设备 id。
     **要给成员的某台设备，请填设备 id**：设备名谁都能改，成员的会话里限定设备的规则只按设备 id 认；设备名只对服务器主机自己的设备算数。
   - **用到 Mac 设备时提醒 Claude**：默认开。
   - **成员的会话也给**：默认关（只给服务器主机本人的会话）。打开后成员只看得到「所有 Mac」的规则和按设备 id 写给他自己设备的规则。
   - **Mac 包目录**：留空 = `<数据根>/plugin-data/mac-client/packages/`（启用时自动建好）。
3. 把构建好的包放进包目录，文件名带版本号，版本号就是包里 `version.json` 的 `version`：
   `Bridge-2026.11.25.1430-mac.zip`。文件名里写不了时放一个同名 `.json`：`Bridge-mac.zip.json` → `{"version": "2026.11.25.1430", "notes": "…"}`。
   详情页状态块会列出认到的最新版本，认不出版本号的包会点名。

## 接口

版本比较：按 `.` 和 `-` 切段、逐段按数字比、缺的段当 0（与桌面客户端 `compareVersions` 同一口径）。同一版本同时有 zip 和 dmg 时 zip 优先。

### 设备通道（Mac 客户端用，带设备令牌）

`<能力基址>` = `<服务端地址>/d/<设备令牌>`，与 Windows 客户端的 `/client/version` 同一套。

- `GET <能力基址>/client/mac/version?current=<本机版本>`
  - 200：`{ version, fileName, size, sha256, notes, downloadPath: "/client/mac/download", updatedAt, current?, newer? }`（`current` 合格时才回 `current` / `newer`）
  - 404：还没放 Mac 包（或这台 bridge 关了设备通道）；401：令牌无效 / 已吊销 / 登记它的登录已退出（`reason` 同核心）；503：暂时核验不了，稍后再试。
  - 插件没装或关着时，核心对这个路径回 410。
- `GET|HEAD <能力基址>/client/mac/download[?name=<文件名>]`：不带 name 发版本信息里那个文件；支持 `Range: bytes=…`（206）。

### 登录态（网页、手机 App、插件页面）

- `GET /api/plugin/mac-client/release?current=<版本>` →
  `{ available, version, notes, files: [{ name, kind: "zip"|"dmg", size, sha256, updatedAt, url }], url, current?, newer? }`；没有包时 `{ available: false, version: null, files: [] }`。
- `GET|HEAD /api/plugin/mac-client/download?name=<文件名>`：同上，支持 Range。

### 管理员自查（只有服务器主机）

- `GET /api/plugin/mac-client/translate?path=<路径>&to=auto|mac|server&device=<设备>`：不给 path 列出规则与有问题的行。
- `GET /api/plugin/mac-client/hint?session=<会话 id>`：看自己的会话会拿到什么提示。

## 已知局限

- 「会话连接了哪台设备」插件公共接口里没有，借了核心内部函数 `@bridge/core/runtime/chat-prefs.mjs` 的 `deviceLinkFor`（详情页「清单体检」会提示）。
  拿不到时退回「自动」：恰好一台在线就看它，好几台在线就只点出其中的 Mac。新会话第一条消息时也是「自动」。
- macOS 提示只给 Claude（每轮参数能 await 查设备；给别的 agent 的提示只能同步算）。换算工具各 agent 都有。
- 「这一轮是不是服务器主机本人」插件公共接口里也没有，借了 `@bridge/core/runtime/principal.mjs` 的 `can(身份, 'server.manage')`
  （与 `ctx.http.host` 同一个判断）。拿不到时一律当成员：规则里写的设备名不算数，只按设备 id 认。
- 设备通道核验设备令牌是插件拿同一张令牌回头问本机 bridge 的 `GET /api/device/whoami`（node:http 直连本机，不走代理）。
  绕这一圈之后，核心看到的对端永远是 `127.0.0.1`：按 IP 的限速与审计记不到 Mac 的真实地址。要根治得有上游提供的
  「按设备令牌认人」接口（类似 `ctx.http.device`），插件才能不绕这一圈。
- 免鉴权的本机实例（NO_AUTH）上，核心的回环守卫排在插件的设备通道中间件后面，所以插件按同一标准先查一遍 Host / Origin 是回环，不是就回 403。
