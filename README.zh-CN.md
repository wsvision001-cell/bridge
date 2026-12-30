<p align="center">
  <a href="https://agentsdimension.ai/zh/"><img src="docs/images/banner-zh.webp" alt="Bridge：自托管的 AI agent 工作台。官网 agentsdimension.ai" width="100%"></a>
</p>

<p align="center">
  <a href="https://agentsdimension.ai/zh/"><b>官网</b></a> &nbsp;·&nbsp;
  <a href="https://agentsdimension.ai/zh/download.html"><b>下载</b></a> &nbsp;·&nbsp;
  <a href="https://agentsdimension.ai/zh/try.html"><b>在线体验</b></a> &nbsp;·&nbsp;
  <a href="https://agentsdimension.ai/zh/deploy.html"><b>部署</b></a> &nbsp;·&nbsp;
  <a href="https://agentsdimension.ai/zh/changelog.html"><b>更新日志</b></a> &nbsp;·&nbsp;
  <a href="README.md"><b>English</b></a>
  <br><sub>Windows · Linux · Docker · Android · 任意浏览器 &nbsp;|&nbsp; Apache-2.0</sub>
</p>

Bridge 让 **Claude Code、Codex、Antigravity 与 dimensio** 在你自己的电脑或服务器上运行，手机、桌面客户端和任何浏览器都能随时接着用。agent、文件、会话与凭据都留在运行 Bridge 的那台机器上，中间不经过我们的服务器，也没有遥测。

<p align="center">
  <a href="https://agentsdimension.ai/zh/apps.html"><img src="docs/images/devices-zh.webp" alt="Bridge 在笔记本和手机上" width="100%"></a>
</p>

## 能做什么

<table>
  <tr>
    <td width="50%" valign="top">
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/chat-zh-dark.webp"><img src="docs/images/chat-zh-light.webp" alt="Claude Code 对话，右侧停靠着终端"></picture>
      <p><b>四家 agent，一处使用。</b>Claude Code 走官方 Agent SDK，Codex 用你的 ChatGPT 账号，Antigravity 用你的 Google 账号，dimensio 可接多家模型服务。侧边停靠文件、终端、浏览器与改动审阅。</p>
    </td>
    <td width="50%" valign="top">
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/agents-zh-dark.webp"><img src="docs/images/agents-zh-light.webp" alt="正在运行的工作流与它的子 agent"></picture>
      <p><b>agent 之间可以协作。</b>一件事分给几个 agent，汇报回到同一个对话。每个子 agent 在做什么都能点开看，审批在手机上就能处理，额度恢复或断线重连后接着做。</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/files-zh-dark.webp"><img src="docs/images/files-zh-light.webp" alt="工作空间里的一个照片文件夹"></picture>
      <p><b>完整的工作空间。</b>浏览、编辑与预览文件：图片、视频、PDF、Office、Markdown、EPUB 与代码。文件和网页可用链接分享，支持密码与有效期。</p>
    </td>
    <td width="50%" valign="top">
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/studio-zh-dark.webp"><img src="docs/images/studio-zh-light.webp" alt="Media Studio 的图片作品"></picture>
      <p><b>Media Studio。</b>用你接入的服务生成图片、视频、语音与音乐，你和 agent 都能用。</p>
    </td>
  </tr>
</table>

## 安装

| | |
|---|---|
| **Windows** 10 / 11 | [下载安装包](https://github.com/Wode44398/bridge/releases/latest)，服务端与桌面客户端合在一起，不需要管理员权限 |
| **Linux** | 一条命令装成系统服务，适用于 Debian 12、Ubuntu 22.04 及以上：[生成安装命令](https://agentsdimension.ai/zh/deploy.html) |
| **Docker** | 一份 Compose 文件，数据都在一个卷里，见下文 |
| **Android** 7.0+ | 手机浏览器打开 `<服务器地址>/download/android`，安装后扫服务器屏幕上的配对码 |
| **iPhone、iPad、Mac** | 用浏览器打开服务器地址 |

> 非官方项目，与 Anthropic、OpenAI、Google 无隶属或背书关系；Claude、Claude Code 是 Anthropic 的商标。使用者需自行遵守所用服务的条款。代码以 [Apache-2.0](LICENSE) 授权，随附的第三方素材见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)，数据去向与外联见 [docs/COMPLIANCE.md](docs/COMPLIANCE.md)。

## 用 Docker 部署（推荐）

需要：一台 Linux 服务器（x86_64 或 arm64，建议 2 核 4G 以上）、[Docker](https://docs.docker.com/engine/install/) 与 Compose 插件。

```bash
git clone https://github.com/Wode44398/bridge.git bridge && cd bridge
cp .env.example .env
nano .env            # 至少填 Claude 认证那一项，见下文
docker compose up -d --build
```

第一次构建要几分钟。起来之后取访问令牌：

```bash
docker compose exec bridge npm run -s show-token
```

浏览器打开 `http://127.0.0.1:8787`（服务器本机，或用 `ssh -L 8787:127.0.0.1:8787 你的服务器` 转到自己电脑上），选「用访问令牌登录」，填上面那串。这个令牌就是管理员身份，别外传。

手机 App 扫码连上（先按下文「从外网访问」开好公网地址；局域网直连见 [docs/deploy-docker.md](docs/deploy-docker.md)）：

```bash
docker compose exec bridge node src/cli.mjs pair --wait   # 终端里出配对二维码和 8 位配对码，等手机连上
```

完整的 Docker 部署说明（`.env` 里的选择、部署形态、老数据卷、常见问题）见 [docs/deploy-docker.md](docs/deploy-docker.md)。

### Claude 认证（必填，二选一）

- **Claude 订阅（Pro / Max）**：在任意一台装了 [Claude Code](https://docs.claude.com/en/docs/claude-code) 的电脑上运行 `claude setup-token`，把输出的令牌填进 `.env` 的 `CLAUDE_CODE_OAUTH_TOKEN`。
- **API key**：在 [console.anthropic.com](https://console.anthropic.com) 创建，填进 `ANTHROPIC_API_KEY`。

改完 `.env` 运行 `docker compose up -d` 生效。

### 从外网访问

服务默认只在服务器本机 `127.0.0.1:8787` 开放。要让手机和朋友从外网访问，最省事的是在产品里开：

**「设置 › 服务器 › 网络 › 公网访问」（推荐，Docker / Linux / Windows 都一样）**：用访问令牌登录后打开，四选一——

- **临时地址**：一键拿到 `https://….trycloudflare.com`，不用注册、不用域名；服务器或隧道每次重启都会换地址，适合先试用。正经临时地址远程连着时，「设置 › 服务器」不让你重启 / 更新服务器（地址一换就连不回来了），要在服务器本机操作，或先换成 Cloudflare 隧道。
- **Cloudflare 隧道**：域名托管在 Cloudflare 时用，地址固定。在 Cloudflare 控制台 Zero Trust → Networks → Tunnels 新建隧道，把令牌（整条安装命令也行）粘进来；再给隧道加一个 Public Hostname，Service 填 `http://localhost:8787`（cloudflared 就跑在服务端旁边）。
- **自己的域名**：已经有反向代理（见下面 B）时，只填公网地址，用于分享链接、扫码登录，并定时检查能不能打开。
- **关闭**。

服务端自己托管 cloudflared：PATH 里有就用，没有就从官方 GitHub Release 下载固定版本到数据目录（校验 SHA-256）；随服务端起停、崩了自动重拉，每 45 秒探一次隧道与公网地址；隧道本身连不上 Cloudflare 才自动重启（本机经公网探自己不通只在界面提示，代理软件的 fake-ip / TUN 常让本机探不通而外面好好的）。状态、当前地址、最近日志都在那一页。令牌只存在数据目录的 `public-access.json`（权限 0600），界面和接口都不回显。

也可以用下面两种老办法（二选一，别和上面的同时开同一条隧道）：

**A. Cloudflare Tunnel 单独跑一个容器（不用开端口、不用管证书）**：域名需托管在 Cloudflare。

1. Cloudflare 控制台 → Zero Trust → Networks → Tunnels → 新建隧道（类型 Cloudflared），复制安装命令里的 token。
2. 在隧道的 Public Hostname 里加一条：子域名随意（如 `bridge.example.com`），Service 填 `http://bridge:8787`。
3. `.env` 里填 `TUNNEL_TOKEN=<token>`、`BRIDGE_PUBLIC_ORIGIN=https://bridge.example.com`，然后：

```bash
docker compose --profile tunnel up -d
```

**B. 自己的反向代理**：例如 Caddy（自动申请证书）：

```
bridge.example.com {
    reverse_proxy 127.0.0.1:8787 {
        header_up -CF-Connecting-IP
    }
}
```

Nginx（证书另行配置）：

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name bridge.example.com;
    # ssl_certificate …; ssl_certificate_key …;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header CF-Connecting-IP "";
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_buffering off;
        proxy_read_timeout 600s;
        client_max_body_size 0;
    }
}
```

反向代理要求：

- **写上访客的来源头**（`X-Forwarded-For`、`X-Forwarded-Proto`）。服务器靠它区分「本机直连」和「经反向代理进来的外部访问」，漏写的话，外网的人会被当成坐在服务器前，登录限频也会把所有人算成同一个来源。Caddy 的 `reverse_proxy` 默认会写；Nginx 默认不写，照上面加。用 `$remote_addr` 覆盖，别用会保留访客自填内容的 `$proxy_add_x_forwarded_for`；`CF-Connecting-IP` 服务器会优先采用，前面没有 Cloudflare 时要清掉，免得访客自己填一个（前面确有 Cloudflare 时保留它，并只放行 Cloudflare 的来源地址）。
- **保留原始 `Host` 头**。Caddy 的 `reverse_proxy` 默认保留；Nginx 默认不保留，要加 `proxy_set_header Host $http_host;`（`$host` 会丢掉端口号，只在用 443 端口时等价）；cloudflared 默认保留，别配 `httpHostHeader`。不保留的话，手机 App 换候选地址时验不过服务器身份（hello 协议签名里带着主机名），只能停在原地址、不会自动跟过去。
- **支持长连接**（对话是 SSE 流）：Nginx 记得 `proxy_buffering off;`，超时调到几分钟以上。

hello 防的是「连错服务器」和「经隧道转发的冒充」，不防能直连服务器的转发者，也不防明文窃听——公网上请一律用 https。

**备用线路**：同一台服务器可以有几个公网地址（例如主地址走 Cloudflare 隧道，另有一条经自己的 VPS 反向代理进来），App 与桌面客户端会自动选快的、断了换另一条。地址已经能通之后，在「设置 › 服务器 › 网络」里登记，最多 4 条，即时生效；登记时服务器会从该地址回访自己，检查来源头、`Host` 与证书：漏写来源头或改了 `Host` 的不启用，访客能自己填来源头的给出提醒，都附改法（服务器自己够不着该地址、改由你当前的设备代查时，查不出访客自填这一项）。在界面上停用或删除线路只是不再让设备使用它，入口仍然开着，要自己关掉反向代理。也可以在 `config.json` 写 `"publicAltOrigins": ["https://line2.example.com"]`、用 `"shareOrigin"` 指定分享链接用哪个地址（重启生效，不经检查），或用环境变量 `BRIDGE_PUBLIC_ALT_ORIGINS`（逗号分隔）、`BRIDGE_SHARE_ORIGIN` 指定——设了环境变量，界面上就只读。

### 手机 App 与临时地址

- **App 由服务端自己发**：手机浏览器打开 `<你的地址>/download/android` 就能下载这台服务器对应版本的安装包（多人服务器要先登录）；App 内更新也只问它连着的这台服务器，服务器只发版本号不高于自己的包。安装包来源依次是：程序目录里本地出的包、数据根的缓存、`apkMirror` 镜像、公开发布清单（`apkFeed`）。相关配置：`apkFeed`（https 的 `latest.json` 地址，`false` 关）、`apkPrefetch`（`false` 不缓存到数据根）、`appReleasePage`（可选的发布页链接）；环境变量 `BRIDGE_APK_FEED`、`BRIDGE_APK_PREFETCH=0`、`BRIDGE_APP_RELEASE_PAGE`。版本对齐策略见 `src/runtime/apk-source.mjs` 文件头。
- **临时地址每次重启都会换**，App 自己跟：在线时服务端把新地址推给连着的 App；离线时回家连上和服务器同一个 Wi-Fi，App 经局域网读到新地址，或在启动时逐个验签它记下的候选地址。网页和分享出去的链接不会自动跟，要换成新地址；长期用请换成 Cloudflare 隧道或自己的域名。

### 客户端

- **浏览器**：直接打开你的域名。
- **安卓 App / 电脑客户端**：在设置里的「服务器地址」填你的域名。

### 邀请朋友

在服务器上生成一次性邀请码，发给对方，对方在登录页选「注册」填它：

```bash
docker compose exec bridge node src/cli.mjs invite              # 普通账号（默认 7 天有效）
docker compose exec bridge node src/cli.mjs invite full --ack   # 完全信任账号：有命令行，等同管理员
docker compose exec bridge node src/cli.mjs users               # 查看已有账号与未用的邀请码
```

要先打开「轻量共享」（「设置 › 服务器 › 成员」，或安装时选「也给别人用」）。邀请与账号管理只能在服务器本机执行，外网请求一律拒绝。

- **普通账号**：没有命令行，只能在自己的目录里读写，各自的文件互相看不到；服主默认只看得到他们的会话标题、时间和用量，看内容要对方在设置里允许。这是防误操作的逻辑隔离，不是面向恶意用户的沙箱——只邀请你信任的人。
- **完全信任账号**（旧称 Pro）：有命令行、终端和浏览器，**等同管理员**——能读到服务器上所有人的对话、文件和全部凭据，所以要加 `--ack` 表示知道这一点。

你填的是 Anthropic API Key 时，成员直接共用；填的是 Claude 订阅时，默认不给成员用（Anthropic 的条款规定个人订阅只限本人使用），要给的话在「设置 › 服务器 › 成员 › 注册与默认额度」打开。Linux 服务器上打开「成员沙箱」以后，成员可以登录自己的账号、填自己的 API Key，互相看不到（[部署文档第 5、12 节](docs/deploy-linux.md)）。同一页可以给成员设默认额度。

---

## 可选功能

都在 `.env` 里，留空就是不开：

| 功能 | 需要 |
|---|---|
| dimensio 分页 | 任一厂商的 key：`ANTHROPIC_API_KEY` / `OPENAI_API_KEY`(+`OPENAI_BASE_URL`) / `GEMINI_API_KEY` / `KIMI_API_KEY` / `ZHIPU_API_KEY` / `QWEN_API_KEY` / `MIMO_API_KEY`；也可以进 dimensio 的设置里填 |
| Media Studio 的图像 / 视频 / 语音 / 音乐生成（Google Vertex AI） | 开了 Vertex AI 的 GCP 项目和一份凭据：登录后在「设置 › 模型中心 › Vertex AI」里上传服务账号 JSON（或自己电脑上 gcloud 生成的 application_default_credentials.json）、填项目 ID 即可，即时生效。也可以照旧用环境变量：`VERTEX_PROJECT`，服务账号 JSON 放进数据卷（如 `docker compose cp key.json bridge:/data/gcp-key.json`）并设 `GOOGLE_APPLICATION_CREDENTIALS=/data/gcp-key.json` |
| Office 文档预览 | `WITH_OFFICE=1`，然后 `docker compose up -d --build` |
| ChatGPT · Codex 分页 | 不用装 Codex：VPS 上会自动下载运行组件（第一次用到时从官方源下到数据卷 `/data/.bin/codex`，约 150MB，按固定的 sha256 校验，只下一次；离线部署把官方压缩包 `codex-app-server-package-<目标>.tar.gz` 放进 `/data/.bin/codex/`，或构建时 `WITH_CODEX_CLI=1` 直接装进镜像）。加 ChatGPT 账号走设备码登录：先在 ChatGPT 网页「设置 › 安全」里打开设备码登录 |

以下功能依赖桌面系统或原主机环境，在 Linux 服务器上不可用：手机操控、本机 / 远程桌面操控、dimensio 的「本机模型」、删除进回收站。

## 日常维护

```bash
# 更新
git pull && docker compose up -d --build

# 日志
docker compose logs -f bridge

# 备份：所有数据都在 bridge-data 这个卷里（配置、令牌、账号、会话、文件）
docker run --rm -v bridge_bridge-data:/data -v "$PWD":/backup busybox tar czf /backup/bridge-data.tgz -C /data .

# 换访问令牌（旧令牌立即失效）
docker compose exec bridge npm run -s token && docker compose restart bridge
```

数据卷里的布局：

```
/data/config.json        服务端配置（含访问令牌），可手改，改完重启
/data/workspace/         管理员的工作空间（Claude 的工作目录）
/data/users/             注册用户各自的目录与账号数据
/data/dimensio/          dimensio 的会话、记忆、工作区
/data/home/              容器用户的 HOME（~/.claude 会话记录、Codex 登录态等）
/data/uploads, media/    上传与生成的媒体
```

## Windows 电脑客户端与功能扩展

Releases 里有 Windows 安装包 `bridge-client-setup-<版本>.exe`（装在当前用户下，不用管理员权限）。安装时二选一：

- **成为服务端**：这台电脑就是主机，完整的 bridge 跑在本机，手机和别的电脑连它。
- **成为客户端**：连到已有的主机（在主机托盘点「客户端接入」拿配对码），agent 真跑在这台电脑上，AI 请求经主机中转。

安装包是**基础版**：只有 Claude 分页和底座（浏览器、工作空间、终端、扩展中心）。其余分页是**功能扩展**，从同一个 Release 下载对应的离线包，在「设置 › 管理插件」点「上传离线包」，重启后出现对应分页：

| 离线包 | 内容 |
|---|---|
| `bridge-module-codex-<版本>.zip` | Codex 分页（自带 Codex 程序） |
| `bridge-module-agy-<版本>.zip` | Antigravity 分页（需要本机装好并登录 Google 的 `agy` CLI） |
| `bridge-module-dimensio-<版本>.zip` | dimensio 分页（多厂商 agent 工作台） |
| `bridge-module-studio-<版本>.zip` | Media Studio：图像 / 视频 / 语音 / 音乐生成，以及各分页助手的媒体工具 |

离线包必须和安装包是同一版本（版本号相同），不同版本的会被拒装。可以随时卸载、撤销；开关就是这个功能的总开关。客户端自动更新时，已装的扩展会一起换成新版。

**首次启动要联网下载 Claude Code 运行组件**：安装包不内嵌 Claude Code。本机装了同版本的 Claude Code 就直接用；没有的话，本机服务端第一次启动时从官方 npm 源下载（约 116 MB，解开约 257 MB，只需一次；官方源慢时自动换到 npmmirror），进度在「设置 › Claude Code」里看。离线部署：在 `config.json` 写 `claudeCliPath`（或环境变量 `BRIDGE_CLAUDE_CLI`）指向已有的 Claude Code；`BRIDGE_CLAUDE_CLI_DOWNLOAD=0` 或 `"claudeCliDownload": false` 关掉自动下载；`claudeCliRegistry` / `BRIDGE_CLAUDE_CLI_REGISTRY` 加自己的 npm 源（排在最前）。

**本机服务端常驻**：首次设置后默认开机自启（登录 Windows 后在托盘里启动，**电脑没登录时服务不运行**）；插着电时不会闲置睡眠（用电池时照常睡眠，可在设置里关）；托盘「退出」默认只是隐藏到托盘，服务端照常在线，要停服务端得明着点「退出并停止服务端」。详见 [client/docs/server-guide.md](client/docs/server-guide.md)。

从源码打包安装包与离线包：见 [client/README.md](client/README.md)。

## 用 systemd 一键装（没有 Docker 的 Linux）

Debian / Ubuntu。把仓库克隆到 `/opt/bridge` 这类位置（别放在 `/root` 下），然后：

```bash
sudo bash scripts/server/install.sh                     # 可选 --claude-token <令牌>，公网访问 --quick-tunnel 或 --tunnel-token <Cloudflare 隧道令牌>
```

脚本会装好依赖与 Node 24，建系统用户 `bridge`，数据放在 `/var/lib/bridge`，写 `bridge.service`（systemd 托管、崩了自动拉起），第一次安装时**打印一次访问令牌**——`config.json` 里只存它的哈希，请当场存好。可以重复执行：已有的数据、令牌、账号不动。默认只监听 `127.0.0.1:8787`，对外走隧道或反代（见上面「从外网访问」）；`--public` 改成监听所有网卡，`--help` 看全部选项。出站只能走代理的机器，先 `export HTTPS_PROXY=http://代理:端口` 再跑。

`--quick-tunnel` / `--tunnel-token` 就是替你在「设置 › 服务器 › 网络 › 公网访问」里选好临时地址 / Cloudflare 隧道（顺带装 cloudflared），隧道由服务端自己托管；以前的版本另起过 `bridge-tunnel.service` 的，带上这两个选项之一重跑会把它换成服务端托管。临时地址装完会打出来，之后每次重启会变，以那里显示的为准。

```bash
sudo bridgectl access                  # 部署形态、地址、令牌与配对的取法
sudo bridgectl pair                    # 终端里出配对二维码，手机 App 扫码连上
sudo bridgectl update                  # 更新：以服务用户拉代码、装依赖、重建前端；有新代码再重启
sudo bridgectl update --no-restart     # 只更新；再到「设置 › 服务器 › 运行状况」点「重新启动」，选「对话结束后」，不打断正在跑的对话
sudo bridgectl logs                    # 日志（「设置 › 服务器 › 运行状况 › 最近日志」也能看最近几百行）
```

装成用户服务（不带 sudo 装的）时，上面的命令都去掉 `sudo`。系统服务**别**直接 `sudo bash scripts/server/update.sh`：那是让 root 执行一份服务用户（也就是 agent 的身份）改得动的脚本，原因见 [docs/deploy-linux.md](docs/deploy-linux.md) 第 4 节「权限边界」。完整的 Linux 部署说明（两种装法、给谁用、部署形态、bridgectl 全部命令、卸载）也在那里。

装好后用访问令牌登录，给朋友开账号、定额度都在「设置 › 服务器 › 成员」里：发邀请码或直接建号、按人勾选能用的 agent 和额度；默认额度与注册开关在它下面的「注册与默认额度」。

手机 App 的安装包不在服务器上构建：默认从公开发布清单取这台服务器对应版本的包（见上面「手机 App 与临时地址」）；也可以把包传到自己的对象存储，在 `config.json` 里写 `"apkMirror": "<清单地址>"`。

## Windows 上长期托管（Windows VPS 或自己的电脑）

装好依赖、构建好前端后，在管理员 PowerShell 里：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\server\install-windows.ps1 -DataRoot D:\bridge-data
```

装成计划任务：开机就跑、不用登录、崩了自动拉起，「设置 › 服务器」里能重启、能一键更新（`scripts\server\update.ps1`）。完整步骤（装 Node / Git、首次生成令牌、隧道、防火墙、更新、卸载、为什么要输一次密码）见 [docs/deploy-windows.md](docs/deploy-windows.md)。

## 反馈与隐私

数据都在你的服务器上，项目没有遥测，也没有外发的错误自动上报。设置里的「反馈」默认只存在本机（数据根 `feedback/reports`，可用 `feedbackDir` 改位置）；要同时发给开发者，必须三道门同时打开：这台服务器配了中继地址（`feedbackRelay`、环境变量 `BRIDGE_FEEDBACK_RELAY`，或安装时写入的官方地址：Windows 安装包、Linux 安装脚本、Docker 镜像默认都带）、管理员打开 `feedbackUpstream`（默认关）、提交人勾选。汇总端另要 `feedbackInbox.token`。服务端主动联网的场合与开关见 [docs/COMPLIANCE.md](docs/COMPLIANCE.md)。

## 不用 Docker 直接装

需要 Node.js ≥ 22.6（推荐 24）、git，以及编译 node-pty 用的 `python3 make g++`。可选：chromium（agent 浏览器）、ffmpeg、7z、LibreOffice。

```bash
npm ci --omit=dev
npm --prefix harness ci --omit=dev
npm --prefix harness/web ci && npm --prefix harness/web run build
npm --prefix web ci && npm --prefix web run build
BRIDGE_DATA_ROOT=$HOME/bridge-data npm start
```

首次启动会在数据目录生成 `config.json`；`BRIDGE_DATA_ROOT=… npm run -s show-token` 取令牌。Claude 认证可以用环境变量 `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY`，或 `npm run set-auth -- <令牌>` 写进配置。长期运行请交给 systemd 之类的进程管理器，并以非 root 用户运行（Claude Code 不允许 root 跑免确认会话）。

## 文档

- [docs/deploy-linux.md](docs/deploy-linux.md)：Linux 无界面服务端（install.sh、bridgectl、部署形态、权限边界）
- [docs/deploy-docker.md](docs/deploy-docker.md)：Docker / Compose 部署
- [docs/deploy-windows.md](docs/deploy-windows.md)：Windows 计划任务托管
- [docs/migrate-server.md](docs/migrate-server.md)：把服务端搬到另一台机器
- [docs/local-qwen-image.md](docs/local-qwen-image.md)：本机出图（可选）
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)：身份、owner 键、数据布局与多用户约束
- [docs/COMPLIANCE.md](docs/COMPLIANCE.md)：数据去向、反馈与外联

## 参与贡献

欢迎提 issue 和 PR。先读 [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)（[English](CONTRIBUTING.md)）：怎么起隔离的开发实例、测试命令、素材与许可闸门，以及碰到 Claude Code 或多用户数据的代码要守的规矩。用编码 agent 干活的，让它先读 [AGENTS.md](AGENTS.md)；只对你自己有用的 agent 规则写进 `CLAUDE.local.md`（已在 `.gitignore` 里，不提交）。
