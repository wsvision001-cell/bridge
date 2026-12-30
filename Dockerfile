# bridge 服务端镜像：bridge（手机 / 桌面 / 网页前端 + Claude 等 agent 的后端）连同 dimensio 分页。
# 用法见 docs/deploy-docker.md。所有可变数据都在 /data（一个卷），镜像本身可以随时重建替换。
#
#   docker compose up -d --build
#   docker compose exec bridge node src/cli.mjs pair      # 手机扫码配对
#
# 可选构建参数：
#   WITH_OFFICE=1       额外装 LibreOffice（Word/Excel/PPT 预览转 PDF 用，镜像大约多 600MB）
#   WITH_CLAUDE_CLI=1   把 Claude Code 运行组件（Agent SDK 的平台包，约 250MB）留在镜像里。默认 0：它是 Anthropic 的
#                       专有二进制，公开发布的镜像不预装（开源路线 2.2 / N6）；服务端第一次启动时从官方 npm 源下载到
#                       数据卷 /data/.bin/claude-code（按 SDK 自带的 sha256 校验，进度在「设置 › Claude Code」），只下一次。
#                       自己构建、离线部署时可以设 1。
#   WITH_CODEX_CLI=1    构建时就把 Codex 运行组件（OpenAI 的独立 codex-app-server 发行包，Apache-2.0，压缩包约 150MB）下进
#                       镜像的 /app/.bin/codex。默认 0：镜像小一些，ChatGPT · Codex 分页第一次用到时由服务端从官方源
#                       （releases.openai.com，不通走 GitHub Releases）下到数据卷 /data/.bin/codex，按固定的 sha256 校验，只下一次。
#                       构建机要能连外网；走代理时照常传 --build-arg HTTPS_PROXY=...（Docker 预置的构建参数）。
#   WITH_FEEDBACK_RELAY=0  不带官方反馈中继地址：反馈只存在数据卷里，设置里没有转发开关。默认 1：带地址，但转发默认关，
#                       要管理员打开、提交人勾选才发。改过源码再分发镜像的请设 0。

# ── 构建阶段：装全部依赖、编译原生模块、构建两套前端 ─────────────────────────────
FROM node:24-bookworm-slim AS build

ARG WITH_CLAUDE_CLI=0

# node-pty 在 Linux 上没有预编译包，要现场编译。apt 下载断了自动重试几次（网络不稳的机器上构建常见）
RUN echo 'Acquire::Retries "5";' > /etc/apt/apt.conf.d/80-retries \
 && apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 先只拷依赖清单，依赖层能吃缓存
COPY package.json package-lock.json ./
COPY web/package.json web/package-lock.json web/
COPY harness/package.json harness/package-lock.json harness/
COPY harness/web/package.json harness/web/package-lock.json harness/web/
RUN npm ci --omit=dev \
 && npm --prefix harness ci --omit=dev \
 && npm --prefix harness/web ci \
 && npm --prefix web ci \
 && if [ "$WITH_CLAUDE_CLI" != "1" ]; then rm -rf node_modules/@anthropic-ai/claude-agent-sdk-*; fi

COPY . .

# bridge 前端 → public/app；dimensio 前端 → harness/web/dist（bridge 页面也会从同一份源码编入 dimensio 组件）
RUN npm --prefix harness/web run build \
 && npm --prefix web run build \
 && rm -rf web/node_modules harness/web/node_modules

# 参数在用到它的这一层才声明：切换它不会让上面的依赖层、前端层失效。构建阶段没设 BRIDGE_DATA_ROOT，数据根就是 /app，
# 下好的落在 /app/.bin/codex，随 /app 拷进运行阶段；运行时数据卷里没有就认程序目录里这份。
# NODE_USE_ENV_PROXY=1：让 Node 自带的 fetch 认 HTTPS_PROXY（服务端运行时由 net-proxy.mjs 接管，构建时没有它）。
ARG WITH_CODEX_CLI=0
RUN if [ "$WITH_CODEX_CLI" = "1" ]; then \
      NODE_USE_ENV_PROXY=1 node --input-type=module -e "const m = await import('./src/runtime/codex-cli.mjs'); const p = await m.ensureCodexCli(); if (!p) { console.error('这个平台没有 Codex 运行组件'); process.exit(1); } console.log(p);"; \
    fi

ARG WITH_FEEDBACK_RELAY=1
RUN case "$WITH_FEEDBACK_RELAY" in 0|false|no|off) node scripts/server/channel.mjs --off ;; *) node scripts/server/channel.mjs ;; esac

# ── 运行阶段 ────────────────────────────────────────────────────────────────────
FROM node:24-bookworm-slim

ARG WITH_OFFICE=0

# git / ripgrep：Claude Code 自己要用；chromium：agent 的浏览器工具与截图；ffmpeg：视频缩略图与转码；
# 7z / bsdtar：解压；fonts-noto-cjk：中文网页截图与文档预览不出豆腐块；tini：正确转发信号、收僵尸进程。
RUN echo 'Acquire::Retries "5";' > /etc/apt/apt.conf.d/80-retries \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates git ripgrep curl tini \
      chromium fonts-noto-cjk fonts-noto-color-emoji \
      ffmpeg p7zip-full libarchive-tools unzip \
      python3 \
 && if [ "$WITH_OFFICE" = "1" ]; then apt-get install -y --no-install-recommends libreoffice-core libreoffice-writer libreoffice-calc libreoffice-impress; fi \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=build --chown=node:node /app /app
COPY --chmod=0755 docker/entrypoint.sh /usr/local/bin/bridge-entrypoint

# 数据全部落在 /data：bridge 的 config.json（含访问令牌）、上传、媒体、分享、注册账号、
# 工作空间；HOME 也指到这里，于是 Claude 会话记录（~/.claude）、Codex 登录态等一并在卷里。
# dimensio 的可写状态：DIMENSIO_DATA_DIR 把 harness 原本落在自己目录（镜像里，一重建就没）的默认位置整体改到卷里——
# 设置页填的厂商 key 与自定义服务（custom-providers）靠它保住；下面逐项写明的照旧优先。
# BRIDGE_DEPLOY=docker：部署形态（src/config/deploy-profile.mjs）——听所有网卡（对外由 compose 的端口映射决定）、
# 不带 Claude in Chrome、不做保持唤醒；新数据卷默认「只给我自己」，要给别人用在 .env 里设 BRIDGE_AUDIENCE=shared。
# BRIDGE_CLI：日志与提示里教人敲的运维命令前缀。
ENV NODE_ENV=production \
    BRIDGE_DEPLOY=docker \
    BRIDGE_CLI="docker compose exec bridge node src/cli.mjs" \
    BRIDGE_DATA_ROOT=/data \
    HOME=/data/home \
    BRIDGE_BROWSER=/usr/bin/chromium \
    HEADLESS_BROWSER=/usr/bin/chromium \
    DIMENSIO_DATA_DIR=/data/dimensio \
    SESSIONS_DIR=/data/dimensio/sessions \
    MEMORY_DIR=/data/dimensio/memory \
    KNOWLEDGE_DIR=/data/dimensio/knowledge \
    DIMENSIO_CONFIG_FILE=/data/dimensio/runtime-config.json \
    DIMENSIO_QUICK_FILE=/data/dimensio/quick.json \
    PROJECTS_FILE=/data/dimensio/projects.json \
    WORKSPACE_DIR=/data/dimensio/workspace \
    HARNESS_ENV_FILE=/data/dimensio/.env

RUN mkdir -p /data && chown node:node /data
VOLUME /data

# Claude Code 不许以 root 跑带绕过权限的会话——用镜像自带的 node 用户（uid 1000）
USER node
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8787/healthz >/dev/null || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "bridge-entrypoint"]
CMD ["node", "src/server.mjs"]
