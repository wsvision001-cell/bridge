<#
.SYNOPSIS
  组装 bridge-client 的程序目录（staging），安装包就是把它打成一个 exe。

.DESCRIPTION
  从 claude-bridge 仓库**挑**出客户端真正要的东西，装 production 依赖，再把客户端自己的那层
  （desktop 壳 / agent）放进去。

  2026-10-21 起安装包以**瘦客户端**为主体（中继并进服务端，「成为客户端」链路下线）：
    始终安装  desktop\（Electron 壳）、agent\、app-core\ → {app}\app（bridge 源码 src\ + 精简 node-pty：
              设备执行层——看屏幕、操作电脑、内置浏览器、终端——就是这份源码里的模块）
    可选组件  app-server\ → {app}\app（public\、package.json、完整 node_modules）+ runtime\（便携 Node）：
              勾「同时在本机装服务端」时才装，壳负责拉起与守护

  刻意不做成"复制整个仓库"：主机仓库里混着大量只属于家里那台的东西——
  隧道配置、apk、qq-bot、手机操控剧本、几百 MB 的会话与媒体归档、还有 config.json
  里的真凭据。那些一个都不能进客户端。

  基础版只有 Claude（安装包模块化，见 bridge build\design\安装包模块化方案.md）：
  Media Studio / Codex / Antigravity / dimensio 四个功能扩展的代码、依赖、前端 chunk、harness 一律不进主包，
  由 build\pack-modules.mjs 另出离线包（与本次 staging 共用同一个打包号 buildId）。

.EXAMPLE
  powershell -File build\stage.ps1
  powershell -File build\stage.ps1 -Rebuild        # 顺便重新构建前端
#>
param(
  [string]$BridgeRepo = '',      # 不给：client\ 的上一级是 bridge 仓库（公开仓库布局）就用它，否则用本机默认位置
  [string]$Out = '',
  [switch]$Rebuild,        # 顺便重建 harness 前端（dimensio 离线包要用 harness\web\dist）
  [switch]$SkipWebBuild,   # 复用上次的干净前端构建（$WebOut），只调复制逻辑时省时间
  [switch]$SkipNpm,
  # 写进 bridge-client.exe 版本信息的正式产品名（Windows 搜索 / 任务管理器显示它），与安装器开始菜单快捷方式同名
  # ——Electron 发通知时按它在开始菜单根目录找 <产品名>.lnk，对不上就会自建一张（「Electron.lnk」就是这么来的）。
  # 安装器经 make-installer.ps1 从 version.json 读它（iss 里的 AppDisplayName 只是单独跑 ISCC 时的兜底，与这里保持一致）。
  [string]$ProductName = 'Bridge',
  # 发行渠道身份：Windows 通知 / 任务栏认的 AppUserModelID。写进 version.json，壳（setAppUserModelId）与安装器快捷方式
  # 都读这一份。已装用户的任务栏固定与通知归属认它，不要随手改（改法与影响见开源路线文档 2.4 / D4）。
  [string]$AppUserModelId = 'io.github.claude-bridge',
  # 构建期渠道：反馈中继地址，写进本机服务端的 bridge-build.json（src/runtime/feedback-upstream.mjs 读）。
  # 官方安装包默认带官方中继（环境变量 BRIDGE_FEEDBACK_RELAY 可换）；有地址也要管理员主动打开、提交人同意才发
  # （表单里勾选，或在对话里同意 Claude 代报）。-NoFeedbackRelay = 这个安装包没有反馈外发通道（开服管理员连开关都看不到）。
  # 公开源码里没有默认值，这个默认只在维护者的打包脚本里。
  # 用的是官方中继时，一并写去向声明 feedbackDest（The Bridge 的公开 GitHub Issue）：界面与 Claude 据此告诉提交人「会公开」，
  # 服务端推送时带 distro:'bridge'，中继据此开 Wode44398/bridge 的 Issue（11-24 前是 claude-bridge-releases；src/config/distro.mjs 的 channelFeedback / relayDistro）。
  [string]$FeedbackRelay = $(if ($env:BRIDGE_FEEDBACK_RELAY) { $env:BRIDGE_FEEDBACK_RELAY } else { 'https://muse-bridge-feedback.huole8610.workers.dev' }),
  [switch]$NoFeedbackRelay
)

$ErrorActionPreference = 'Stop'
$ClientRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
if (-not $BridgeRepo) {
  $up = Split-Path $ClientRoot -Parent
  # 不是仓内布局：环境变量 BRIDGE_REPO，再不然是用户目录下的 claude-bridge（源码里不写死任何人的路径）
  $BridgeRepo = if (Test-Path (Join-Path $up 'src\server.mjs')) { $up } elseif ($env:BRIDGE_REPO) { $env:BRIDGE_REPO } else { Join-Path $HOME 'claude-bridge' }
}
if ($AppUserModelId -notmatch '^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$') { throw "-AppUserModelId 格式不对：$AppUserModelId" }
if ($NoFeedbackRelay) { $FeedbackRelay = '' }
if ($FeedbackRelay -and $FeedbackRelay -notmatch '^https?://[^\s/]+') { throw "-FeedbackRelay 要是 http(s) 网址：$FeedbackRelay" }
# staging 默认落在 vault 外面。两个理由，第二个是被坑出来的：
# ① 它是 770MB 的中间产物，没道理堆在 Obsidian 库里；
# ② 库内的 `.asar` 会被某个常驻程序独占打开（实测：同内容改名 .txt 不锁、同文件放
#    C:\ 不锁、放 vault 里必锁），于是 stage.ps1 第一步「清空 staging」永远删不掉
#    desktop\resources\default_app.asar，重跑必失败。发布物（exe + latest.json）仍在
#    client\dist —— 中继读的是那儿。
if (-not $Out) { $Out = Join-Path $env:LOCALAPPDATA 'bridge-client-build\stage' }
$Out = [System.IO.Path]::GetFullPath($Out)
# bridge 前端的干净构建（vite emptyOutDir）：不用仓库里的 public\app——那里为了「构建即部署」
# 攒着 7 天的旧 hash 资产（实测十来份旧 app-main，20MB 死重），也混着各扩展的 chunk。
$WebOut = Join-Path (Split-Path $Out -Parent) 'webapp'

# 打包号：基础版与各功能扩展离线包共用，扩展中心据此拒装不同一次打包的离线包。
$version = (Get-Date -Format 'yyyy.MM.dd.HHmm')
$commit = (& git -C $BridgeRepo rev-parse --short HEAD 2>$null)
$buildId = "$version+$commit"

function Step($msg) { Write-Host "`n[$([DateTime]::Now.ToString('HH:mm:ss'))] $msg" -ForegroundColor Cyan }

# ── 0. 校验来源 ────────────────────────────────────────────────────────────
if (-not (Test-Path (Join-Path $BridgeRepo 'src\server.mjs'))) {
  throw "在 $BridgeRepo 找不到 src\server.mjs —— 用 -BridgeRepo 指对路径"
}

# ── 1. 前端 ────────────────────────────────────────────────────────────────
if (-not $SkipWebBuild) {
  Step "干净构建 bridge 前端 → $WebOut"
  Push-Location (Join-Path $BridgeRepo 'web')
  # BRIDGE_APK_OUT = vite 的「改道 + 清空输出目录」开关（apk 出包同款），不碰仓库的 public\app
  $env:BRIDGE_APK_OUT = $WebOut
  try { & npm run build; if ($LASTEXITCODE) { throw 'bridge 前端构建失败' } }
  finally { Remove-Item Env:\BRIDGE_APK_OUT -EA SilentlyContinue; Pop-Location }
}
if (-not (Test-Path (Join-Path $WebOut 'bridge-modules.json'))) {
  throw "缺少干净的前端构建（$WebOut\bridge-modules.json）—— 去掉 -SkipWebBuild 重跑"
}
if ($Rebuild) {
  Step '重新构建 harness 前端（dimensio 离线包用）'
  Push-Location (Join-Path $BridgeRepo 'harness')
  try { & npm run build; if ($LASTEXITCODE) { throw 'harness 前端构建失败' } } finally { Pop-Location }
}

# ── 2. 清空 staging ────────────────────────────────────────────────────────
Step "清空 staging：$Out"
if (Test-Path $Out) { Remove-Item -Recurse -Force $Out }
$App = Join-Path $Out 'app-server'    # 可选的本机服务端组件（装到 {app}\app，见 bridge-client.iss）
$Core = Join-Path $Out 'app-core'     # 始终安装：src\ + node-pty（也装到 {app}\app）
New-Item -ItemType Directory -Force -Path $App | Out-Null
New-Item -ItemType Directory -Force -Path $Core | Out-Null

# robocopy 的返回码 0-7 都是成功，>=8 才是错误。
function Copy-Tree($src, $dst, [string[]]$xd = @(), [string[]]$xf = @()) {
  $args = @($src, $dst, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:2', '/W:1')
  if ($xd.Count) { $args += '/XD'; $args += $xd }
  if ($xf.Count) { $args += '/XF'; $args += $xf }
  & robocopy @args | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy 失败（$LASTEXITCODE）：$src → $dst" }
}

# ── 3. 搬 bridge 服务端 ────────────────────────────────────────────────────
Step '复制 bridge 服务端'
Copy-Tree (Join-Path $BridgeRepo 'src') (Join-Path $App 'src') -xf @('*.test.mjs')
# public\ 里除了 app\（下面用干净构建替换）都照搬：图标、壁纸、旧版单页等核心静态资源。
Copy-Tree (Join-Path $BridgeRepo 'public') (Join-Path $App 'public') -xd @((Join-Path $BridgeRepo 'public\app'))

# 前端：干净构建里属于功能扩展的 chunk / 字体 / public 目录（bridge-modules.json 说了算）不进基础版——
# 它们随各自的离线包走，静态路由在主目录找不到时回落到已装扩展的 web\。
$mods = Get-Content (Join-Path $WebOut 'bridge-modules.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if (@($mods.leaks.PSObject.Properties).Count) { throw "前端构建里有扩展源码漏进核心 chunk（bridge-modules.json 的 leaks），先修再出包" }
$xf = @(); $xd = @()
foreach ($m in $mods.modules.PSObject.Properties) {
  $xf += @($m.Value.files | ForEach-Object { Split-Path $_ -Leaf })
  $xd += @($m.Value.publicDirs | ForEach-Object { Join-Path $WebOut $_ })
}
Copy-Tree $WebOut (Join-Path $App 'public\app') -xd $xd -xf $xf
Write-Host ("  前端：排除扩展文件 {0} 个、目录 {1} 个" -f $xf.Count, $xd.Count)

# 根目录只带 package 清单，其余（状态 json、日志、隧道配置、admin 脚本、apk、
# 给桌面版 Claude Code 用的 mcp-media.mjs）一律不带。功能扩展（modules\）与 harness（dimensio）
# 也不带——各自进离线包（build\pack-modules.mjs）。
foreach ($f in @('package.json', 'package-lock.json')) {
  $s = Join-Path $BridgeRepo $f
  if (Test-Path $s) { Copy-Item $s (Join-Path $App $f) -Force }
}
# 手机 App（开源路线 S1-4「手机 App 跟着服务端走」）：环境变量 BRIDGE_STAGE_WITH_APK=1 时，把同一份代码出的
# ClaudeBridge-offline-<versionCode>.apk（build-apk.ps1 产物，版本号必须正好等于 versions.mjs）带进本机服务端组件，
# 装好后 /api/app/version、/download/android 直接可用。默认不带：本机自己出的 apk 可能是经私有 overlay 出的包，
# 不能随公开安装包发出去——CI 用公开源码出的 apk 时再开。没带也不要紧：本机服务端会按 sha256 从公开发布页把同一版拉到数据根
# （src/runtime/apk-source.mjs）。
if ($env:BRIDGE_STAGE_WITH_APK -eq '1') {
  $apkCode = (Select-String -Path (Join-Path $BridgeRepo 'src\config\versions.mjs') -Pattern 'APP_VERSION_CODE = (\d+)').Matches[0].Groups[1].Value
  $apkSrc = Join-Path $BridgeRepo "ClaudeBridge-offline-$apkCode.apk"
  if (-not (Test-Path $apkSrc)) { throw "BRIDGE_STAGE_WITH_APK=1 但找不到 $apkSrc —— 先在同一份代码上跑 build-apk.ps1" }
  Copy-Item $apkSrc (Join-Path $App (Split-Path $apkSrc -Leaf)) -Force
  Write-Host ("  手机 App：带上 {0}（{1} MB）" -f (Split-Path $apkSrc -Leaf), [math]::Round((Get-Item $apkSrc).Length / 1MB, 1))
}

# ── 5. 装 production 依赖 ──────────────────────────────────────────────────
if ($SkipNpm) {
  Write-Warning '跳过 npm ci —— 这份 staging 缺 node_modules，不能直接跑，只用于验证复制逻辑。'
} else {
  Step '装 bridge 依赖（production）'
  Push-Location $App
  try {
    & npm ci --omit=dev --no-audit --no-fund; if ($LASTEXITCODE) { throw 'bridge npm ci 失败' }
    # 2026-11-13 起不再卸 @google/genai、google-auth-library：模型中心的 Vertex 上游与「Google 云凭据」接口已进核心
    # （src/runtime/model-hub/vertex.mjs、google-clients.mjs），主包卸掉它们 = 装机版一启动就 ERR_MODULE_NOT_FOUND
    # （公开版 v2026.11.13.0849 事故）。Media Studio 离线包照旧自带一份，两边不冲突。
  } finally { Pop-Location }
  # 核心代码顶层 import 的第三方包必须都在主包里（漏了就是装机版起不来），见 check-core-deps.mjs
  & node (Join-Path $PSScriptRoot 'check-core-deps.mjs') $App
  if ($LASTEXITCODE) { throw '核心代码引用的依赖在主包里不全（见上面的清单）' }

  # claude.exe（Claude Code 可执行文件，Agent SDK 的平台包 @anthropic-ai/claude-agent-sdk-<平台>）不进安装包
  # （开源路线 2.2 / N6：它是 Anthropic 的专有二进制，预装进产品要另签商业条款）。本机服务端首次启动时用这台电脑已装的
  # Claude Code，或从官方 npm 源下到数据根、按 SDK 自带 manifest.json 的 sha256 校验（bridge 的 src/runtime/claude-cli.mjs）。
  # 平台包是 SDK 的可选依赖，npm ci 照样会装：这里删掉；SDK 包本身（含 manifest.json）要留着——校验值就在里面。
  $aiDir = Join-Path $App 'node_modules\@anthropic-ai'
  $platformPkgs = @(Get-ChildItem $aiDir -Directory -Filter 'claude-agent-sdk-*' -EA SilentlyContinue)
  foreach ($p in $platformPkgs) { Remove-Item -Recurse -Force -LiteralPath $p.FullName }
  Write-Host ("  不内嵌 Claude Code 可执行文件：删掉 SDK 平台包 {0} 个（{1}）" -f $platformPkgs.Count, (($platformPkgs | ForEach-Object Name) -join ', '))
  if (-not (Test-Path (Join-Path $aiDir 'claude-agent-sdk\manifest.json'))) {
    throw "Agent SDK 里没有 manifest.json（$aiDir\claude-agent-sdk）——首启下载 Claude Code 要靠它校验，不能出包"
  }
}

# ── 5b. 瘦身 ───────────────────────────────────────────────────────────────
# npm 装下来的东西里有一百多 MB 是运行时根本用不到的：node-pty 的 conpty.pdb
# 一个就 6 MB（×2 份），加上各种 sourcemap。安装包每一 MB 都要走一次网络传到目标
# 电脑上，砍掉它们没有任何代价。
if (-not $SkipNpm) {
  Step '瘦身'
  $before = (Get-ChildItem $App -Recurse -File | Measure-Object Length -Sum).Sum

  # 调试符号：纯粹给崩溃分析用，客户端不需要。
  Get-ChildItem $App -Recurse -File -Filter '*.pdb' -EA SilentlyContinue | Remove-Item -Force -EA SilentlyContinue
  # sourcemap：客户端用户不会去 devtools 里读打包前的源码。
  Get-ChildItem $App -Recurse -File -Filter '*.map' -EA SilentlyContinue | Remove-Item -Force -EA SilentlyContinue
  # sharp 的 wasm 兜底版：win32-x64 上有原生版就永远走不到它。
  $wasm = Join-Path $App 'node_modules\@img\sharp-wasm32'
  if (Test-Path $wasm) { Remove-Item -Recurse -Force $wasm -EA SilentlyContinue }
  # TypeScript 类型声明与包内变更文档（保留全部 LICENSE / NOTICE 合规文件）：运行时永不读取，砍掉数千个拖慢安装解压的碎片文件
  $nmRoot = Join-Path $App 'node_modules'
  if (Test-Path -LiteralPath $nmRoot) {
    Get-ChildItem -LiteralPath $nmRoot -Recurse -File -EA SilentlyContinue |
      Where-Object {
        $_.Name -like '*.d.ts' -or $_.Name -like '*.d.mts' -or $_.Name -like '*.d.cts' -or
        $_.Name -like 'CHANGELOG*' -or $_.Name -like 'HISTORY*' -or $_.Name -ieq 'README.md' -or $_.Name -like '*.markdown'
      } |
      Remove-Item -Force -EA SilentlyContinue
    # 剔除 prebuilds 中非 win32-x64 的异构平台预编译目录（安装包固定面向 win32-x64）
    Get-ChildItem -LiteralPath $nmRoot -Recurse -Directory -Filter 'prebuilds' -EA SilentlyContinue | ForEach-Object {
      Get-ChildItem -LiteralPath $_.FullName -Directory -EA SilentlyContinue |
        Where-Object { $_.Name -ne 'win32-x64' } |
        Remove-Item -Recurse -Force -EA SilentlyContinue
    }
  }

  $after = (Get-ChildItem $App -Recurse -File | Measure-Object Length -Sum).Sum
  Write-Host ("  省下 {0} MB" -f [math]::Round(($before - $after) / 1MB, 1))
}

# ── 6. 搬客户端自己那层 ────────────────────────────────────────────────────
Step '复制客户端运行时'
Copy-Tree (Join-Path $ClientRoot 'agent') (Join-Path $Out 'agent')
# Web Bridge 浏览器扩展（用户在自己的 Edge / Chrome 里「加载解压缩的扩展」选这个文件夹；客户端连上时按版本号让它自己重载）
Copy-Tree (Join-Path $ClientRoot 'web-bridge') (Join-Path $Out 'web-bridge') -xf @('*.test.*')
# 原先这里还有 launcher\（排障控制台）与 host\（独立中继）：中继并进服务端、「成为客户端」链路下线后都不再随包。

# ── 6b. 拆出「始终安装」的那份 ────────────────────────────────────────────
# 瘦客户端没装本机服务端也要能当设备：设备执行层（看屏幕 / 键鼠 / UI Automation / 内置浏览器）
# 是 src\runtime 里的零依赖 ESM 模块，终端要 node-pty（N-API，Electron 直接能载）。
# src\ 整体只有几 MB，整份随客户端走，本机服务端组件也直接用它（两份都装到 {app}\app）。
Step '拆出始终安装的部分（源码 + node-pty）'
Move-Item -LiteralPath (Join-Path $App 'src') -Destination (Join-Path $Core 'src')
$ptySrc = Join-Path $App 'node_modules\node-pty'
if (Test-Path $ptySrc) {
  $ptyDst = Join-Path $Core 'node_modules\node-pty'
  New-Item -ItemType Directory -Force -Path $ptyDst | Out-Null
  Copy-Item (Join-Path $ptySrc 'package.json') $ptyDst -Force
  Copy-Tree (Join-Path $ptySrc 'lib') (Join-Path $ptyDst 'lib') -xf @('*.test.js', '*.map')
  # 只要 win32-x64 的预编译件（其它平台的十几 MB 白占）；调试符号前面瘦身时已删
  Copy-Tree (Join-Path $ptySrc 'prebuilds\win32-x64') (Join-Path $ptyDst 'prebuilds\win32-x64') -xf @('*.pdb')
  $ptyMb = [math]::Round((Get-ChildItem $ptyDst -Recurse -File | Measure-Object Length -Sum).Sum / 1MB, 1)
  Write-Host "  node-pty（精简）：$ptyMb MB"
} elseif (-not $SkipNpm) {
  throw "依赖装完却没有 node-pty（应在 $ptySrc）——设备终端会不可用"
} else {
  Write-Warning '跳过 npm ci：app-core 里没有 node-pty，这份 staging 的设备终端不可用'
}

# ── 7. Node 运行时 ─────────────────────────────────────────────────────────
Step '取便携 Node 运行时'
& (Join-Path $PSScriptRoot 'fetch-node.ps1') -Out (Join-Path $Out 'runtime')

# ── 8. 原生桌面壳 ──────────────────────────────────────────────────────────
Step '组装原生桌面壳（Electron + Win32 原生加速 + app.asar）'
$NativeAddon = Join-Path $ClientRoot 'desktop\win32-native.node'
$NativeSrc = Join-Path $ClientRoot 'desktop\native\win32_native.c'
if ((Test-Path -LiteralPath $NativeSrc) -and ((-not (Test-Path -LiteralPath $NativeAddon)) -or ((Get-Item -LiteralPath $NativeSrc).LastWriteTimeUtc -gt (Get-Item -LiteralPath $NativeAddon).LastWriteTimeUtc))) {
  try {
    & (Join-Path $PSScriptRoot 'build-native.ps1') -OutFile $NativeAddon
  } catch {
    if (Test-Path -LiteralPath $NativeAddon) {
      Write-Warning "重编 win32-native.node 跳过（沿用已有二进制）：$($_.Exception.Message)"
    } else {
      Write-Warning "未编译 win32-native.node（客户端将自动回落纯脚本路径）：$($_.Exception.Message)"
    }
  }
}
$DesktopOut = Join-Path $Out 'desktop'
& (Join-Path $PSScriptRoot 'fetch-electron.ps1') -Out $DesktopOut -BridgeRepo $BridgeRepo -ProductName $ProductName
# Electron 版本以分发目录里的 version 文件为准（fetch-electron.ps1 的 -Version 是唯一来源，别在这里再写死一份）
$electronVersion = (Get-Content -LiteralPath (Join-Path $DesktopOut 'version') -Raw).Trim().TrimStart('v')
$DesktopAsar = Join-Path $DesktopOut 'resources\app.asar'
& node (Join-Path $PSScriptRoot 'pack-asar.mjs') --src (Join-Path $ClientRoot 'desktop') --out $DesktopAsar
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $DesktopAsar)) {
  throw '打包 desktop\resources\app.asar 失败'
}

# ── 8b. 素材闸门（公开版出包：BRIDGE_EDITION=public）────────────────────────
# 安装包里不能有第三方受版权素材：字体按 name 表、已知第三方文件按内容哈希（bridge 仓库 scripts\public\asset-gate.mjs）。
if ($env:BRIDGE_EDITION -eq 'public') {
  Step '素材闸门（公开版）'
  & node (Join-Path $BridgeRepo 'scripts\public\asset-gate.mjs') --root $Out --mode dist
  if ($LASTEXITCODE -ne 0) { throw '素材闸门没过：staging 里有第三方受版权素材（清单见上）' }
}

# ── 9. 版本清单 ────────────────────────────────────────────────────────────
$manifest = [ordered]@{
  version     = $version
  buildId     = $buildId
  builtAt     = (Get-Date).ToString('o')
  nodeVersion = (& (Join-Path $Out 'runtime\node.exe') -v).Trim()
  # 不写打包机上的源码路径（version.json 随安装包发出去；源码位置只留在不进包的 stage-meta.json）
  bridgeCommit = $commit
  shell        = 'electron-native'
  electron     = $electronVersion
  # 壳据此清掉旧版留下的「Electron.lnk」（main.cjs 的 repairPackagedShortcuts）；make-installer 据此给快捷方式起名
  productName  = $ProductName
  # 壳的 setAppUserModelId 与安装器快捷方式都读这一项（单一来源）
  appUserModelId = $AppUserModelId
  layout       = 'thin-client'   # app-core（始终）+ app-server / runtime（可选组件「本机服务端」）
}
# 不带 BOM —— 见 install-host.ps1 里同一处的说明。
$utf8 = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText((Join-Path $Out 'version.json'), ($manifest | ConvertTo-Json), $utf8)
# bridge 读它判断装的离线包是不是同一次打包（src/modules/registry.mjs 的 baseBuildId）；
# feedbackRelay = 构建期渠道的反馈中继地址（-NoFeedbackRelay 时不写，见上面 -FeedbackRelay）。
# 渠道（公开版 = BRIDGE_EDITION=public）：本机服务端据此在扩展中心隐去这一版不提供的扩展（src/modules/registry.mjs 的 buildEdition）
$edition = if ($env:BRIDGE_EDITION -eq 'public') { 'public' } else { 'private' }
$buildInfo = [ordered]@{ buildId = $buildId; version = $version; commit = $commit; edition = $edition }
if ($FeedbackRelay) { $buildInfo['feedbackRelay'] = $FeedbackRelay.TrimEnd('/') }
if ($FeedbackRelay -and $FeedbackRelay.TrimEnd('/') -eq 'https://muse-bridge-feedback.huole8610.workers.dev') {
  $buildInfo['feedbackDest'] = [ordered]@{ to = 'The Bridge 的公开 GitHub Issue'; toEn = 'The Bridge' + [char]0x2019 + 's public GitHub issues'; public = $true }
}
[System.IO.File]::WriteAllText((Join-Path $App 'bridge-build.json'), ($buildInfo | ConvertTo-Json), $utf8)
# 交给 build\pack-modules.mjs：同一个打包号、同一份干净前端构建、同一个 Node；edition 让它核对两边是不是同一版
# （公开版 = BRIDGE_EDITION=public：过了素材闸门、不带 overlay 的页面），发往公开 Release 的环节也认它。
[System.IO.File]::WriteAllText((Join-Path $Out 'stage-meta.json'), ([ordered]@{ buildId = $buildId; version = $version; edition = $edition; bridgeRepo = $BridgeRepo; webOut = $WebOut } | ConvertTo-Json), $utf8)

$size = [math]::Round((Get-ChildItem $Out -Recurse -File | Measure-Object Length -Sum).Sum / 1MB, 1)
Step "完成：$Out（$size MB，版本 $version）"
Write-Host "  下一步： node build\pack-modules.mjs（出功能扩展离线包：Media Studio / Codex / Antigravity / dimensio） → powershell -File build\make-installer.ps1"
