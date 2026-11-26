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
5. **成员工作空间与开机自动挂载**：成员只写一条总规则，**完全信任档**成员的 Mac 开机自动挂上他自己的文件夹；NAS 统一凭据由管理员配，服务端加密保存、加密下发。
   **普通档成员由 bridge 沙箱隔离，Mac 不挂 NAS、不下发凭据。** 启用前请先读下面「成员工作空间与自动挂载」一节里的说明。
6. **NAS 连不上时**：不改工作空间、不改对照表、不换路径，只做三件事——标红提示管理员、拦下受影响的会话、恢复后自动放行（见下面「NAS 连不上时」）。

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

## NAS 连不上时

服务端（或某条规则指向的共享）访问不了 NAS 时，**不会**把工作空间改指到别的目录，也不会自动改对照表或换路径：

1. **标红**：配对页（两个标签页顶上）、设置页状态块（tone 变 error，多一行「NAS 连不上」）、成员状态表（`nas-down`）、已保存对照行的挂载小标签。
2. **通知管理员**（`ctx.notify`）：同一个共享连着两轮探测不通才报一次，一直不通不再重复；全部恢复后报一次「已恢复」。
3. **拦下受影响的会话**：受影响的会话发消息时，消息不进 agent，直接回一句中文：
   - 服务端连不上工作目录所在的 NAS（成员目录在 NAS 上而 NAS 不通；管理员的项目在某条规则的服务端前缀下而那里不通）：
     「工作空间所在的 NAS 无法访问，请管理员检查」。管理员和所有成员（含普通档）的会话都受影响。
   - 服务端能访问，但会话连着的那台 Mac 上应挂的盘没挂上：「这台 Mac 上 <共享> 未挂载，请检查 NAS 或联系管理员」。
     只对会用到 Mac 挂载的人：管理员和完全信任档成员（普通档成员的 Mac 本来就不挂）。判断依据是 Mac 自己的上报：
     会话连着（或自动选中）的 Mac 在线、工作目录落在某条要自动挂载的规则（成员是他自己的目录）里、上报里这一项的状态不是 `ok`。
     没有上报、上报里没有这一项、会话没连 Mac、好几台在线 Mac 里有任何一台没证据或挂着，都不拦。
     插件看不出「这一轮」会不会真的碰 Mac 路径，所以是按「连着这台 Mac 且工作目录对应的盘没挂上」拦的。

怎么探测（`lib/nas-health.mjs`）：先 TCP 连 NAS 的 445 端口，连不上直接判不通，一个文件系统调用都不发（SMB 卡住会占着线程池）；
连得上再 `stat` 范围的路径，每个共享一个并发 1 的限流器、2.2 秒时限（单共享名额在挂死 `stat` 返回前不提前释放，避免同一挂死共享抢光全局名额；排在自家挂死 `stat` 后的复探仍判不通）。结果缓存：通的 20 秒、不通的 10 秒；后台每 15 秒探一轮。
钩子路径有总耗时硬上限（默认 6 秒，低于 8 秒钩子超时），超时按已有缓存兜底（已确认不通才拦，没证据放行）；**探测自己出错（抛了、限流器排队满）一律不拦**，只记日志，且不会把已确认的不通状态抹成未知。范围只含有网络位置的东西：成员目录所在的 usersRoot（或各自链到网络上的成员目录），
和对照表里有网络位置的服务端前缀；本机盘、服务端自己的共享不管。设置页「NAS 连不上时拦下受影响的会话」（`guard`，默认开，热更新）可关掉拦截（标红和通知照旧）。

**只能拦 Claude 的会话。** 做法是插件的 `ctx.claude.hook('UserPromptSubmit', …)`，返回 `{ block: true, reason }`：钩子只挂在 Claude（含 Claude 的定时任务）上，
`ctx.claude.hook` 没有 `agents` 参数；dimensio、Antigravity、Codex 没有对应的钩子，它们的会话不会被拦（Antigravity 另有按工具调用的审批策略
`ctx.claude.permission(…, { agents: ['agy'] })`，但那是逐个工具拒绝，不是拦消息，这一版没做）。没有 `claude.hook` 能力的老服务端上插件照常工作，只是不拦，状态块里写明。
「消息被拦时界面上怎么显示 reason」取决于 Claude CLI 对 `decision: 'block'` 的处理，需要真机看一眼。

换算工具 `translate_path`：目标在 Mac 上、而 Mac 的上报显示这条规则要的盘没挂上时，**拒绝给路径**，回
`{ ok: false, reason: 'not-mounted', mounted: false, message: 'NAS 未挂载，请管理员检查（…）。不要改用别的目录，也不要在 /Volumes 下自己建目录。' }`，
不带任何 Mac 路径（给了，agent 就会往本机的 /Volumes/… 写东西）。有一台 Mac 挂着就照常给；没有上报当没证据，照常给；Mac 路径换回服务端路径不受影响。
给 Claude 的 macOS 提示里也多一句：共享没挂上时不要改用别的目录，也不要在 /Volumes 下自己建目录。

## 成员工作空间与自动挂载

主页「Mac 路径配对」应用分两页：「管理员工作空间」（上面那套：选文件夹 → 自动配对 → 两边实测，逐条规则，设置页手填和按设备写的规则都保留）
和「成员工作空间」。后者让**完全信任档**成员的 Mac 开机自动挂上他自己的文件夹，管理员只写一条总规则。

### 谁的 Mac 挂、谁拿凭据

只给两类设备：服务器主机本人（管理员）的 Mac，和**完全信任档**成员（有命令行：`tier` 不是 `'user'`，即 `ctx.shell` 为真）的 Mac。
**普通档成员的 Mac：挂载清单为空、凭据接口回 403 `tier-not-allowed`、状态表显示「普通档：不需要挂载」。**
普通档成员由 bridge 沙箱隔离（没有命令行），他的工作不经过 Mac 上的挂载；成员总规则对他也不生效（会话里没有换算工具、提示里没有「你的工作目录」那一行）。

档位怎么拿（要可靠，改了下一次请求就生效）：
- 设备通道的请求（取清单、取凭据）没有会话，插件每次现读账号库：动态 `import('@bridge/core/users.mjs')` 的 `listUsers()`（`lib/core-info.mjs` 的 `listAccounts`；
  核心里是热读：写档位时立刻失效，别的进程最多 5 秒）。**不再用 `ctx.ops.call('whoami')`**：核心 `plugins/ops-call.mjs` 的操作名校验 `NAME_RE` 要求名字里带点（`sessions.list` 这种），
  单字的 `whoami` 在真实核心上恒抛 `bad_args`，以前的写法等于死代码；`lib/ops-names.test.mjs` 不 mock、直接调真实的 `pluginOpsCall`，保证插件里再没有不合规的操作名。
- 一个成员现在的状况分七种：`pro`（完全信任且已确认）、`user`（普通）、`pending`（`trustPending`，见下）、`disabled`（停用）、`gone`（账号库里没有，已删除）、
  `service`（服务账号）、`unknown`（账号库读不了、读成空表、账号 id 不合法）。只有 `pro` 才给清单和凭据；`unknown` 宁可少给——不给挂载、不给凭据，也**不叫 Mac 清盘**。
- 会话里（拦截钩子、换算工具）直接用这一轮身份里的 `tier` / `shell`（核心每次请求从账号库现取）。
- 插件每分钟读一次账号列表，档位、停用、待确认情况变了就立刻重算，并把新清单推给已经取过清单的设备。

**遗留的完全信任账号（`trustPending`）**：分档之前建的账号，核心默认记成 `pro` 但标「待管理员确认」（`users.mjs` 的 `trustPending`）。
插件把它们**按普通档处理**：不给挂载清单、不发凭据（403 `tier-not-allowed`，错误文字写「完全信任待管理员确认」）、成员规则 / 提示行不给，状态表显示「完全信任待管理员确认」（不算问题）；
管理员确认保留（`trustAck`）后下一次请求自动放行。**不对它们清盘**（它们多半从没拿到过凭据）：待确认期间只是空清单；若曾经挂过，要等管理员确认「降为普通」才按普通档清盘。

### 什么时候叫 Mac 清盘（`drain`）

`GET mounts` 的响应里有两个显式字段：`drain`（只在要清盘时出现，值为 `true`）和 `reason`（只是说明）。**客户端只认 `drain === true`**：推出自己挂的盘、删掉自己写进钥匙串的那条凭据；
没有这个字段（老服务端）一律不清盘。服务端只在两种情形下设 `drain: true`：

| `reason` | 情形 | `drain` |
|---|---|---|
| `tier-not-allowed` | 成员确认降为普通档 | `true` |
| `account-disabled` | 账号停用，或账号库里已经没有这个账号 | `true` |
| `trust-pending` | 遗留完全信任账号待确认（按普通档处理，不清盘） | 缺省 |
| `disabled` | 自动挂载总开关关着，或成员总规则没启用（管理员的 Mac 关了总开关也是它） | 缺省 |
| `unavailable` | 暂时算不出来：模板无效、服务端定位这位成员的目录失败、读不到 usersRoot、账号库读不了 | 缺省 |

除前两行外，空清单只表示「不再挂新盘」：已经挂着的卷不动、钥匙串里的凭据不删。`drain` 进了清单的 `rev`（空清单变成「空清单 + 清盘」时 rev 也变，客户端才会取到）；`reason` 不进 `rev`。
降档优先于总开关：自动挂载关着时普通档成员的 Mac 照样会被清盘（降档要收回凭据）。账号库被临时读成空表按读不到算（`unknown`），不会让所有成员的 Mac 一起被判「账号已删除」。
若管理员清除了统一 NAS 凭据（而不是降档），完全信任档成员的清单会带显式字段 `clearCredential: true`（同样进入 `rev`，即使自动挂载开关关着也会推送 `credential-changed`）：客户端收到后只删除自己写进钥匙串的凭据条目，不推出已挂上的卷。

### 用法

1. **启用并写模板**：在「成员工作空间」页打开「启用」，在「Mac 上的路径模板」里写含 `{账号}` 的路径，如 `/Volumes/{账号}`
   或 `/Volumes/<共享名>/bridge-users/{账号}`（`{账号}` 代入的是账号 id，不是登录名；占位符要单独占一整段，且只能出现一次）。
   服务端一侧不用填：插件自己读出 usersRoot（成员目录就是 `usersRoot\<账号 id>`），读不到时成员会话一条规则都不给。
2. **配 NAS 凭据**：在同一页填成员登录 NAS 用的统一账号（用户名、密码、可选的域）。服务端加密保存（核心的 `readSecrets / writeSecrets`：
   AES-256-GCM，数据密钥用 DPAPI 包一层，存在 `<插件数据目录>/nas-cred/`），页面从不回显；拿不到加密存储时拒绝保存，不会明文落盘。
   凭据不放在插件配置里：配置的 `secret` 字段在磁盘上是明文。
3. **看状态表**：每位成员一行——他的 Mac 在不在线、是不是已挂上自己的文件夹、没挂上的原因和处理办法、凭据什么时候下发过。点「刷新」让在线的成员 Mac 马上检查并回报（最多等 8 秒）。
4. 「迁移成员目录到…」入口是灰着的占位（把 usersRoot 搬到 NAS 上，后续单独提供）。

设置页里有同样的几项：`memberRule`（启用、模板、允许挂整个共享）、`automount`（开机自动挂载总开关）、对照表每行的「自动挂载」。
都是热更新，不重启插件。老配置里没有这几个键时行为和以前完全一样；回退就是删掉这几个键（或装回旧插件），插件数据目录里的 `nas-cred/` 留着无害，不要了就手工删掉这个文件夹。

### 成员的会话看到什么

- 成员总规则生效时，成员会话只拿到换算到他自己目录（`usersRoot\<他的 id>` ↔ 模板代入后的路径）的规则：原写法一条，服务端目录能解析出 UNC 写法时再一条。
- **成员围栏**：成员会话里的每次换算，都按「服务端那一侧」的路径再查一遍——落在 `_system`、别人的目录、usersRoot 本身、或他自己目录里的 `.bridge` 的，一律回 `denied`
  （「这个位置属于系统或其他成员，不换算」）。管理员写给「所有 Mac」或按设备 id 写给他的规则同样要过围栏，所以就算写过 `\\nas\share ↔ /Volumes/share`
  而 usersRoot 恰好在这个共享下面，成员也换不出 `_system` 或别人的目录。读不到 usersRoot 时围栏是「全部拒绝」。
- 换算工具对成员多一个字段 `macMounted`（`true` / `null` = 没有上报）；他的 Mac 上报这个文件夹没挂上时，换成 Mac 路径的请求被拒绝（`reason: 'not-mounted'`，见上「NAS 连不上时」），不给路径。
- 管理员自查：`GET /api/plugin/mac-client/translate?as=<账号 id>&path=…` 预览某个成员会话会拿到的规则和换算结果。

### 自动挂载做什么

- 以下只对管理员和完全信任档成员的 Mac 说；普通档成员的 Mac 什么都不挂。
- 管理员的 Mac：按对照表里「自动挂载」没关的行，挂它们用到的 SMB 共享（按共享去重；服务端路径的主机就是这台 Mac 自己的行不用挂；用这台 Mac 钥匙串里用户自己存过的密码，服务端不发任何凭据）。
- 成员的 Mac：只挂他自己的文件夹，用统一凭据。**只挂子目录**（NetFS 的「允许挂共享下的子目录」），成员的 Mac 不挂整个共享；模板要求挂整个共享（或挂的范围包含 usersRoot / `_system`）时
  默认拒绝（状态表报 `wide-blocked`），要管理员显式打开「允许成员的 Mac 挂上整个共享」，打开后页面和状态块常驻红色警告。
- 成员的 Mac 不挂管理员按设备写给他的规则（替成员挂别的共享等于替他做决定）；那些规则的路径换算照常可用。
- 挂载点名字固定；同一共享已挂在那儿就复用，出现 `X-1` 这类重复挂载由客户端识别并上报（状态表给出处理办法），不会自动推出用户自己挂的卷。
- 网络暂时不通、NAS 还没起来时客户端退避重试；睡眠唤醒、网络切换后重新检查。`auth-failed` 不按退避重试（多台 Mac 反复输错可能把统一账号锁掉）。

### 说明与建议（页面上「启用前请先读」同样的几条）

- **普通档成员由 bridge 沙箱隔离**：他们的 Mac 不挂 NAS，也不下发凭据。只有完全信任档成员的 Mac 才会自动挂载、拿到统一凭据。
- **完全信任档的命令行与服务进程在同一个系统账户下运行**，本来就能读到服务端上的一切（对话、`.bridge`、各种凭据）；在 NAS 上给统一账号限权对他们没有隔离意义，
  所以**不需要**为此在 NAS 上限权。可选：仍可在 NAS 上对这个账号拒绝 `_system` 与 `.bridge`，当作多一层保险；`.bridge` 在 Mac 上看得到时状态表只给一条提示，不算问题。
- **建议为统一账号在 NAS 上单独建一个普通账号（只开 SMB 服务），不要用 NAS 管理员账号。** 服务端自己访问 NAS 请用另一个账号（服务端进程登录 NAS 用的那个），不要共用这个统一账号。
- **统一账号意味着拿到它的人彼此之间在 NAS 上没有隔离**（完全信任档成员能在自己的钥匙串里看到它）。真正的隔离要「每人一个 NAS 账号」（存储结构留了位置，本轮没做）。
- **凭据经局域网 HTTP 明文通道下发**：已做一次性密钥加密（见下），防得住旁路抓包，防不住能篡改流量的中间人（HTTP 上客户端没法验证服务端是谁；设备令牌本身也走这条通道）。
  录入密码时浏览器到服务端这一段同样是明文，最好在服务端本机上操作。连公网隧道（HTTPS）时这一路有 TLS。
- **撤销某人的访问只能在 NAS 上改密码**，再回到这里更新：凭据下发过一次，就当作这位成员已经知道它了。改完以后所有成员的 Mac 会在下一次挂载时自动拿到新密码；
  客户端立刻删掉旧的钥匙串条目，已经挂着的卷不推出（SMB 会话还在，照常能用）。
- 「允许成员的 Mac 挂上整个共享」打开后，成员的 Mac 挂的范围比他自己的目录大，页面和状态块常驻红色提示。

### 凭据怎么下发（只在需要时、只给该给的设备）

`POST <能力基址>/client/mac/credential`，条件按顺序检查，第一个不满足的回对应的码：令牌有效 → 设备属于成员（否则 403 `not-member-device`）→ 账号存在、没停用、不是服务账号 →
**他是完全信任档且已确认（普通档、待管理员确认的都回 403 `tier-not-allowed`）** →
这台设备在他自己的设备列表里、在线、是 Mac（否则 403 `not-mac-device`）→ 他当前的计划里有要用统一凭据的项（否则 409 `not-needed`）→ 凭据已设置（否则 404 `no-credential`）→
请求里的 `rev` 等于当前 rev（否则 409 `stale-rev`，体里带当前 rev）→ `pub` 是合法的 X25519 公钥（否则 400 `bad-request`）→ 限频：每台设备每小时 6 次、每个账号 10 次、全局 60 次（否则 429 `rate-limited`）。

加密：客户端每次现生成一对 X25519 密钥发来公钥，服务端也现生成一对，ECDH 得共享秘密，HKDF-SHA256（salt 16 字节随机，info = `bridge-mac-credential/v1/` + rev）派生 AES-256-GCM 密钥，
IV 12 字节，AAD = rev，明文是 `{"user","password","domain"}`。响应头 `Cache-Control: no-store`。客户端存进登录钥匙串后就不再要；`rev` 是新的随机数（不从密码派生），改了凭据才会变。
每次下发留一条记录（设备、账号、rev、时间，不带任何秘密），日志只写「已向成员 X 的设备 Y 下发 NAS 凭据」。

凭据不出现在：日志、错误文字、设置页、应用页面的 state 与提示、配置文件、上报、挂载清单。如果你在这些地方看到了密码，请当作 bug 报告。

如果要手工删掉已保存的凭据：先在应用里点「清除凭据」；不行就停掉插件，删除 `<数据根>/plugin-data/mac-client/nas-cred/` 和 `store.json` 里的 `cred` 键。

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

### 路径配对与挂载通道（Mac 客户端用，带设备令牌）

都在 `<能力基址>/client/mac/` 下，请求和响应都是 JSON，带 `"v": 1`。按设备主人分角色：

| 接口 | 主机的设备 | 成员的设备 |
|---|---|---|
| `tasks`（GET） | 是 | 是（只会收到 `mounts` 任务） |
| `report`（POST） | 完整上报 | 只存最小形态（`client`、`role`、`automount`、`errors`），别的字段丢掉 |
| `probe`（POST） | 是 | 403 `not-host-device` |
| `mounts`（GET） | 是 | 是 |
| `credential`（POST） | 403 `not-member-device` | 完全信任档是（条件见上）；普通档、待确认 403 `tier-not-allowed` |

令牌无效回核心原样的 401；NO_AUTH 本机实例上非回环的请求回 403 纯文本 `forbidden`；方法不对回 405。

- `GET tasks?wait=<1..25>&v=1`：长轮询，最多挂 `wait` 秒（缺省 25）。有任务立刻回，没有回 `{ v:1, tasks: [] }`。
  - `Task = { type: "report", reason: "admin" }`：马上上报一次。
  - `Task = { type: "probe", id: "<22 位 base64url>", dir: "<Mac 绝对路径>", expiresAt: "<ISO 时间>" }`：做一次实测。**不下发 secret**。
  - `Task = { type: "mounts", reason: "plan-changed" | "admin" | "credential-changed" }`：马上重新取挂载清单做一轮（成员设备只会收到这一种）。
  - 同一台设备再来一条，旧的立刻回空；插件停用或重启时挂着的请求回 503 `restarting`；全局最多挂 50 条，超了回 503 `busy`。
- `POST report`（≤32 KB）：`{ v:1, client:{version}, host:{names,netbios?,addrs}, fileSharing:{on}, shares:[{name,path}], mounts:[{host,share,sub,mountPoint,addrs}], errors:[{source,message}] }`。
  服务端逐字段清洗（超长截断、超数量丢弃、类型不对的条目丢掉、不收 `user@`）。同一台设备 5 秒内一次，超了回 429 `{ code: "rate-limited", retryAfterSec }`；
  体超限回 413 `too-large`；坏格式 400 `bad-report` / `bad-version`。200：`{ v:1, ok:true, nextReportSec:1800 }`。
- `POST probe`（≤4 KB）：成功 `{ v:1, id, ok:true, read, nonce }`，失败 `{ v:1, id, ok:false, code, message, read }`
  （code：`bad-task | outside | not-dir | symlink | not-found | read-failed | write-failed | exists | busy`）。
  id 不是这台设备名下的、已过期、已用过都回 404 `unknown-probe`；格式不对 400 `bad-probe`。200：`{ v:1, ok:true }`。
- `GET mounts?v=1&have=<planRev>`：挂载清单（普通档、待确认成员的 Mac 永远是空清单、`credential: null`，清盘与否看 `drain`，见上「什么时候叫 Mac 清盘」）。每台设备 5 秒 1 次（超了 429）；服务端自己用 `tasks` 推 `mounts` 任务时会先清掉这台设备的计时，所以推送之后马上重拉不会被自家的限频挡回；`have` 等于当前 rev 回 `{ v:1, changed:false, rev }`；
  否则 `{ v:1, changed:true, role, rev, items:[{ id, kind, hosts[], share, path, mountPoint, method, auth, checkBridgeDir }], credential:{ rev, host } | null, retry:{ minSec, maxSec }, drain?: true, clearCredential?: true, reason?: 'tier-not-allowed' | 'account-disabled' | 'trust-pending' | 'disabled' | 'unavailable' }`。
  **清单里永远没有用户名和密码**。`auth: "keychain"`（管理员的 Mac，用钥匙串里已有的密码）或 `"bridge"`（成员的 Mac，用统一凭据）；`method: "volumes"`（挂到 /Volumes/…）或 `"dir"`（挂到用户目录下）。
- `POST credential`（≤2 KB）：`{ v:1, rev, pub }` → `{ v:1, rev, alg, pub, salt, iv, tag, data }`（见上「凭据怎么下发」）。
- `POST report` 另可带 `automount: { planRev, credRev, items:[{ id, state, mountPoint?, how?, bridgeDirVisible?, nextRetryAt?, rc?, at? }] }`（≤16 项，`id` 必须在这台设备当前的计划里）。
  `mountPoint` 是计划里的预期挂载点，`mountPoints`（≤4）才是实际检测到的挂载点（`suffixed` / `duplicate` / `elsewhere` 时两者不同，状态表按实际的说）；`nextRetryAt` 只留给会按退避重试的状态（`pending host-unreachable mount-failed keychain-locked keychain-error`）。
  `state` 取值：`ok pending auth-failed auth-needed host-unreachable path-missing suffixed duplicate elsewhere mountpoint-taken mountpoint-not-allowed keychain-locked keychain-error no-credential unsupported ejected mount-failed`。
  不上报用户名、密码、钥匙串里别的条目、别的挂载。
- 鉴权前按令牌的哈希限频（每分钟 30 次，表最多 200 条），超了回 429；日志里不写令牌也不写上报里的地址。

### 登录态（网页、手机 App、插件页面）

- `GET /api/plugin/mac-client/release?current=<版本>` →
  `{ available, version, notes, files: [{ name, kind: "zip"|"dmg", size, sha256, updatedAt, url }], url, current?, newer? }`；没有包时 `{ available: false, version: null, files: [] }`。
- `GET|HEAD /api/plugin/mac-client/download?name=<文件名>`：同上，支持 Range。

### 管理员自查（只有服务器主机）

- `GET /api/plugin/mac-client/translate?path=<路径>&to=auto|mac|server&device=<设备>`：不给 path 列出规则与有问题的行。
- `GET /api/plugin/mac-client/hint?session=<会话 id>`：看自己的会话会拿到什么提示。
- `translate` 另有 `as=<账号 id>`：预览这个成员会话拿到的规则（含成员总规则、过了围栏的管理员规则）和换算结果。

## 已知局限

- 路径配对：
  - 逐条配对（选文件夹、实测）只配服务器主机本人的 Mac；成员的 Mac 用「成员工作空间」页的总规则，或在设置页手填设备 id。
  - 映射盘符只认服务端进程自己登录会话里的；以服务账号运行时看不到交互用户映射的盘（会提示改用目录符号链接或 UNC）。
  - 挂成 X-1、或同一共享挂了两次的，不自动保存，只说明原因和处理办法；之后挂载变了只在状态块报 warn 加通知一次，不自动改表。
  - 应用里的文字只有中文，英文界面下只有应用标题是英文（view 拿不到界面语言）。
  - Mac 自己的共享（Mac 当服务器）要求服务端连得上 Mac 的 445 端口，Mac 睡眠时会报「服务端连不上」。
  - Mac 写到 SMB 上的探测文件可能带出 `._` 伴随文件，插件一并清理；共享不允许删除时在提示里点名，请手动删。
  - 设置页保存对照表、成员总规则、自动挂载开关走热更新（不重启插件）；改 `hint` / `members` / `packageDir` 仍会重启插件。
  - 服务端读 `reg` / `net` 的输出按 UTF-8、再按 GB18030 解码；本机共享的路径含其它代码页的字符时可能认不出，此时手填。

- 成员工作空间与自动挂载：
  - **统一账号下成员之间在 NAS 上没有隔离**（见上「说明与建议」）；插件不能改核心，没法把 `.bridge` 挪出成员目录，客户端只检测、状态表给一条提示（完全信任档本来就能读到这些，不算问题）。
  - **局域网 HTTP 防不住能改流量的中间人**：凭据的一次性密钥加密只防被动抓包。
  - usersRoot 靠动态 `import('@bridge/core/config/index.mjs')` 读（`ctx.runtime` 里没有；详情页「清单体检」会提示用了内部接口），账号列表同理读 `@bridge/core/users.mjs` 的 `listUsers`（档位、停用、待确认都从这里来），监听地址读同一个 config 模块的 `LISTEN_HOST`，
    加密存储读 `@bridge/core/extension-secrets.mjs`。读不到时成员相关功能一律关（围栏全拒绝、成员规则不给、凭据不能保存）。
  - NetFS 子目录挂载、JXA 调 NetFS、`security -i` 的转义、NoUI 下是否自动查钥匙串等客户端做法，依据和待真机验证项见设计稿；这些不成立时对应状态表报 `unsupported`。
  - 成员的 Mac 自动挂载不单独征求本人同意：前提是成员自己把设备连到了 bridge（设备档位不是「关闭」），挂的只是他自己的文件夹。
  - 用户把卷推出以后，到下一次唤醒或网络变化之前不会重挂（刻意的）；Mac 上的 `-1` 卷不会被自动推出，要人去处理。
- 「会话连接了哪台设备」插件公共接口里没有，借了核心内部函数 `@bridge/core/runtime/chat-prefs.mjs` 的 `deviceLinkFor`（详情页「清单体检」会提示）。
  拿不到时退回「自动」：恰好一台在线就看它，好几台在线就只点出其中的 Mac。新会话第一条消息时也是「自动」。
- macOS 提示只给 Claude（每轮参数能 await 查设备；给别的 agent 的提示只能同步算）。换算工具各 agent 都有（含「NAS 未挂载」时拒绝给路径）。
- **NAS 连不上、Mac 没挂上时拦消息只对 Claude 的会话有效**（钩子只挂在 Claude 上，见「NAS 连不上时」）；dimensio、Antigravity、Codex 的会话不会被拦，
  但换算工具仍会拒绝给 Mac 路径。会话连着哪台设备是借核心内部函数 `deviceLinkFor` 读的（新会话第一条消息时是「自动」）。
- **凭据只受文件权限保护（非 Windows 服务端）**：统一凭据的加密存储用核心的 `extension-secrets.mjs`。Windows 上数据密钥经 DPAPI 包了一层；
  **非 Windows 服务端上核心退回把数据密钥以明文 `file` 方案写在磁盘上，只靠 `0o600` 文件权限保护**，能读到服务端数据目录的人就能解出统一凭据——界面上说的「加密保存」在这种服务端上只防误看，不防能读磁盘的人。插件不能改核心，这里只如实写明；要防这一点请把服务端放在 Windows 上或限制数据目录的访问。
- 探测 NAS 用 TCP 445 + `stat`；走别的端口的 SMB（少见）或 WebDAV 写法（主机名带 `@`）不做 TCP 预检，只靠 `stat`。
- 「这一轮是不是服务器主机本人」插件公共接口里也没有，借了 `@bridge/core/runtime/principal.mjs` 的 `can(身份, 'server.manage')`
  （与 `ctx.http.host` 同一个判断）。拿不到时一律当成员：规则里写的设备名不算数，只按设备 id 认。
- 设备通道核验设备令牌是插件拿同一张令牌回头问本机 bridge 的 `GET /api/device/whoami`（node:http 直连本机，不走代理）。
  「本机地址」由监听地址和端口推出（与核心 `agent-api/local-origin.mjs` 同一个口径）：端口取 `ctx.runtime.port`；`ctx.runtime` 里没有监听地址，所以动态 `import('@bridge/core/config/index.mjs')` 读 `LISTEN_HOST`（桌面本机实例在里面已折成回环）。
  监听 `0.0.0.0` / `::`、没写、或写的是主机名时连 `127.0.0.1`；写的是回环地址时照写；只听某块网卡的 IP 时连那个 IP；读不到时退回 `127.0.0.1`。（监听地址写成主机名且只绑在某块网卡上的组合没法推出，会连不上，请改成 IP。）
  绕这一圈之后，核心看到的对端永远是 `127.0.0.1`：按 IP 的限速与审计记不到 Mac 的真实地址。要根治得有上游提供的
  「按设备令牌认人」接口（类似 `ctx.http.device`），插件才能不绕这一圈。
- 免鉴权的本机实例（NO_AUTH）上，核心的回环守卫排在插件的设备通道中间件后面，所以插件按同一标准先查一遍 Host / Origin 是回环，不是就回 403。
