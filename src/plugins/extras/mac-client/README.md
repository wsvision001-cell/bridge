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

4. **Mac 路径配对**（主页应用，只有服务器主机能开）：对照表不用再手填。
   选一个服务端文件夹 → 插件查出它真实的网络位置 → 对着 Mac 客户端上报的挂载和共享配出一行 → 两边实测读写通过才存进路径对照表。
   手填的对照表照旧保留，当兜底。

## Mac 路径配对怎么用

1. 主页点「Mac 路径配对」。首页列出已保存的对照、候选文件夹（项目、盘根下指向网络的符号链接、映射盘、本机共享）和各台 Mac 的最近上报。
2. 点一个候选，或「浏览服务端文件夹」进到想用的那一层点「选这个」，或直接输入路径。
3. 结果屏显示这个文件夹的网络位置（经过了哪些链接）和每台 Mac 的结论：
   - 可配对：给出 Mac 上的路径，点「实测并保存」。
   - 配不上：给出具体原因和处理办法（Mac 没挂这个共享、挂成了 X-1 请推出多余的、Mac 没开文件共享、设备不在线……）。
   - 点「刷新 Mac 上报」让在线的 Mac 马上再报一次（最多等 8 秒）。
4. 「实测并保存」：服务端在选定的文件夹里写一个带随机内容的探测文件，Mac 读出来回传；Mac 再写一个自己生成随机内容的文件，服务端读回比对。
   两个方向都通过才写进 `mappings`（备注是「自动配对」），不管成败都会把探测文件删掉。选的路径经过链接 / 映射盘时，默认再存一行 UNC 写法（紧跟在原写法后面）。
   同一服务端路径、同一设备的旧行会被替换（按钮上有确认）。
5. 设置页状态块多了「自动配对 N 条」「Mac 上报」，并在已保存的自动配对行和最新上报对不上时（共享被推出了、改名了）给 warn 和一次通知；
   「重测自动配对」按钮把这些行全部重测一遍，只报结果，不改表。

服务端怎么找网络位置：本身是 UNC 就直接用；盘符路径用 `realpath`（目录符号链接直接得到 `\\主机\共享\…`），目标连不上时逐段 `readlink` 仍能说出指向哪；
映射盘符看 `net use`；服务端本机共享看注册表 `LanmanServer\Shares`。主机名对不上时以实测为准（名字、`.local`、NetBIOS 名、IP 都会比）。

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

### 路径配对通道（Mac 客户端用，带设备令牌，只认服务器主机本人的设备）

都在 `<能力基址>/client/mac/` 下，请求和响应都是 JSON，带 `"v": 1`。成员的设备回 403 `{ code: "not-host-device" }`；
令牌无效回核心原样的 401；NO_AUTH 本机实例上非回环的请求回 403 纯文本 `forbidden`；方法不对回 405。

- `GET tasks?wait=<1..25>&v=1`：长轮询，最多挂 `wait` 秒（缺省 25）。有任务立刻回，没有回 `{ v:1, tasks: [] }`。
  - `Task = { type: "report", reason: "admin" }`：马上上报一次。
  - `Task = { type: "probe", id: "<22 位 base64url>", dir: "<Mac 绝对路径>", expiresAt: "<ISO 时间>" }`：做一次实测。**不下发 secret**。
  - 同一台设备再来一条，旧的立刻回空；插件停用或重启时挂着的请求回 503 `restarting`；全局最多挂 50 条，超了回 503 `busy`。
- `POST report`（≤32 KB）：`{ v:1, client:{version}, host:{names,netbios?,addrs}, fileSharing:{on}, shares:[{name,path}], mounts:[{host,share,sub,mountPoint,addrs}], errors:[{source,message}] }`。
  服务端逐字段清洗（超长截断、超数量丢弃、类型不对的条目丢掉、不收 `user@`）。同一台设备 5 秒内一次，超了回 429 `{ code: "rate-limited", retryAfterSec }`；
  体超限回 413 `too-large`；坏格式 400 `bad-report` / `bad-version`。200：`{ v:1, ok:true, nextReportSec:1800 }`。
- `POST probe`（≤4 KB）：成功 `{ v:1, id, ok:true, read, nonce }`，失败 `{ v:1, id, ok:false, code, message, read }`
  （code：`bad-task | outside | not-dir | symlink | not-found | read-failed | write-failed | exists | busy`）。
  id 不是这台设备名下的、已过期、已用过都回 404 `unknown-probe`；格式不对 400 `bad-probe`。200：`{ v:1, ok:true }`。
- 鉴权前按令牌的哈希限频（每分钟 30 次，表最多 200 条），超了回 429；日志里不写令牌也不写上报里的地址。

### 登录态（网页、手机 App、插件页面）

- `GET /api/plugin/mac-client/release?current=<版本>` →
  `{ available, version, notes, files: [{ name, kind: "zip"|"dmg", size, sha256, updatedAt, url }], url, current?, newer? }`；没有包时 `{ available: false, version: null, files: [] }`。
- `GET|HEAD /api/plugin/mac-client/download?name=<文件名>`：同上，支持 Range。

### 管理员自查（只有服务器主机）

- `GET /api/plugin/mac-client/translate?path=<路径>&to=auto|mac|server&device=<设备>`：不给 path 列出规则与有问题的行。
- `GET /api/plugin/mac-client/hint?session=<会话 id>`：看自己的会话会拿到什么提示。

## 已知局限

- 路径配对：
  - 只配服务器主机本人的 Mac；成员的 Mac 还是在设置页手填设备 id。
  - 映射盘符只认服务端进程自己登录会话里的；以服务账号运行时看不到交互用户映射的盘（会提示改用目录符号链接或 UNC）。
  - 挂成 X-1、或同一共享挂了两次的，不自动保存，只说明原因和处理办法；之后挂载变了只在状态块报 warn 加通知一次，不自动改表。
  - 应用里的文字只有中文，英文界面下只有应用标题是英文（view 拿不到界面语言）。
  - Mac 自己的共享（Mac 当服务器）要求服务端连得上 Mac 的 445 端口，Mac 睡眠时会报「服务端连不上」。
  - Mac 写到 SMB 上的探测文件可能带出 `._` 伴随文件，插件一并清理；共享不允许删除时在提示里点名，请手动删。
  - 设置页保存对照表走热更新（不重启插件）；改 `hint` / `members` / `packageDir` 仍会重启插件。
  - 服务端读 `reg` / `net` 的输出按 UTF-8、再按 GB18030 解码；本机共享的路径含其它代码页的字符时可能认不出，此时手填。

- 「会话连接了哪台设备」插件公共接口里没有，借了核心内部函数 `@bridge/core/runtime/chat-prefs.mjs` 的 `deviceLinkFor`（详情页「清单体检」会提示）。
  拿不到时退回「自动」：恰好一台在线就看它，好几台在线就只点出其中的 Mac。新会话第一条消息时也是「自动」。
- macOS 提示只给 Claude（每轮参数能 await 查设备；给别的 agent 的提示只能同步算）。换算工具各 agent 都有。
- 「这一轮是不是服务器主机本人」插件公共接口里也没有，借了 `@bridge/core/runtime/principal.mjs` 的 `can(身份, 'server.manage')`
  （与 `ctx.http.host` 同一个判断）。拿不到时一律当成员：规则里写的设备名不算数，只按设备 id 认。
- 设备通道核验设备令牌是插件拿同一张令牌回头问本机 bridge 的 `GET /api/device/whoami`（node:http 直连本机，不走代理）。
  绕这一圈之后，核心看到的对端永远是 `127.0.0.1`：按 IP 的限速与审计记不到 Mac 的真实地址。要根治得有上游提供的
  「按设备令牌认人」接口（类似 `ctx.http.device`），插件才能不绕这一圈。
- 免鉴权的本机实例（NO_AUTH）上，核心的回环守卫排在插件的设备通道中间件后面，所以插件按同一标准先查一遍 Host / Origin 是回环，不是就回 403。
