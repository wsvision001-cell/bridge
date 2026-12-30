<#
.SYNOPSIS
  取得 bridge-client 桌面壳使用的 Electron 运行时。

.DESCRIPTION
  优先复用 bridge 仓库 node_modules/electron/dist（版本对得上才用）；没有时才下载官方发行 zip。
  输出目录直接是可运行的 Electron 分发目录，并把 electron.exe 改名为
  bridge-client.exe，写入月桥图标与正式的版本信息（产品名 / 描述 / 公司 / 原始文件名）。
  桌面应用代码由 stage.ps1 随后放进 resources/app。

  版本为什么是 42.11.x（2026-10-21 定）：
    · 42.2.0 自带 Node 24.15.0 / libuv 1.51.0——就是正式服无日志闪退的那个缺陷版本（uv__tcp_connect 栈 cookie，
      libuv#5106/#5107）。设备通道的每次回传都是一次出站 TCP connect，客户端主进程同样踩得到。
    · 42.11.x 自带 Node 24.19.0 / libuv 1.52.1：已对照 nodejs/node v24.19.0 的 deps/uv/src/win/tcp.c，含
      dwOSVersionInfoSize 修复（v24.16.0 起都有）。
    · 留在 42 这个大版本：Chromium 仍是 148，主进程 API 与已验证的 42.2.0 一致，不引入大版本的破坏性改动。
      42 已到维护尾声（45.0.0 于 10-21 发布），换大版本另做一轮验证再换。
  脚本最后用 ELECTRON_RUN_AS_NODE 核对自带 Node 版本，低于 24.16.0 直接失败。
#>
param(
  [Parameter(Mandatory=$true)][string]$Out,
  # 平时由 stage.ps1 传进来；单独跑时默认用户目录下的 claude-bridge（源码里不写死任何人的路径）
  [string]$BridgeRepo = (Join-Path $HOME 'claude-bridge'),
  [string]$Version = '42.11.18',
  # 写进 exe 版本信息的正式产品名：Windows 搜索、任务管理器、「打开方式」都显示它；
  # Electron 发通知时也按它在开始菜单根目录找 / 建 <产品名>.lnk（与安装器的快捷方式同名才不会多出一张）。
  [string]$ProductName = 'Bridge'
)

$ErrorActionPreference = 'Stop'
$Out = [System.IO.Path]::GetFullPath($Out)
if (Test-Path $Out) { Remove-Item -Recurse -Force -LiteralPath $Out }
New-Item -ItemType Directory -Force -Path $Out | Out-Null

function Copy-Tree($src, $dst) {
  & robocopy $src $dst /E /NFL /NDL /NJH /NJS /NP /R:2 /W:1 | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy 失败（$LASTEXITCODE）：$src → $dst" }
}

# 本机仓库里的 Electron 只有版本一致才复用：以前不看版本直接拿，升级 Electron 时会悄悄打进旧运行时。
$cached = Join-Path $BridgeRepo 'node_modules\electron\dist'
$cachedVersion = ''
$versionFile = Join-Path $cached 'version'
if (Test-Path $versionFile) { $cachedVersion = (Get-Content -LiteralPath $versionFile -Raw).Trim().TrimStart('v') }
if ((Test-Path (Join-Path $cached 'electron.exe')) -and $cachedVersion -eq $Version) {
  Write-Host "  复用本机 Electron v$Version" -ForegroundColor DarkGray
  Copy-Tree $cached $Out
} else {
  if ($cachedVersion) { Write-Host "  本机仓库里的 Electron 是 v$cachedVersion，与目标 v$Version 不符，改用官方发行包" -ForegroundColor DarkGray }
  $cacheDir = Join-Path $PSScriptRoot '.cache'
  New-Item -ItemType Directory -Force -Path $cacheDir | Out-Null
  $zip = Join-Path $cacheDir "electron-v$Version-win32-x64.zip"
  if (-not (Test-Path $zip)) {
    $url = "https://github.com/electron/electron/releases/download/v$Version/electron-v$Version-win32-x64.zip"
    Write-Host "  下载 $url" -ForegroundColor DarkGray
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile "$zip.partial"
    Move-Item -LiteralPath "$zip.partial" -Destination $zip -Force
  }
  Expand-Archive -LiteralPath $zip -DestinationPath $Out -Force
}

$exe = Join-Path $Out 'electron.exe'
if (-not (Test-Path $exe)) { throw "Electron 运行时不完整：找不到 $exe" }
$target = Join-Path $Out 'bridge-client.exe'
Move-Item -LiteralPath $exe -Destination $target -Force
# exe 自身的图标资源换成月桥：任务栏兜底、资源管理器、Windows 搜索都取它，只给窗口传 icon 盖不住
& (Join-Path $PSScriptRoot 'set-exe-icon.ps1') -Exe $target -Icon (Join-Path $PSScriptRoot '..\installer\assets\bridge-client.ico')
# 版本信息：不改的话 FileDescription / ProductName 都是「Electron」——Windows 搜索里显示成 Electron，
# 发通知时 Electron 还会在开始菜单根目录自建一张 Electron.lnk。
& (Join-Path $PSScriptRoot 'set-exe-version.ps1') -Exe $target -ProductName $ProductName

# ── 运行时瘦身：裁剪无用语言包与默认欢迎包 ──
# 客户端界面仅支持简体中文与英文（保留 zh-TW / en-GB 兜底），裁掉其余 50+ 个语言包可立省 ~45MB 磁盘与安装包负载
$localesDir = Join-Path $Out 'locales'
if (Test-Path -LiteralPath $localesDir) {
  $keepLocales = @('zh-CN.pak', 'zh-TW.pak', 'en-US.pak', 'en-GB.pak')
  $removedLocales = 0
  $savedBytes = 0L
  foreach ($pak in @(Get-ChildItem -LiteralPath $localesDir -File -ErrorAction SilentlyContinue)) {
    if ($keepLocales -notcontains $pak.Name) {
      $savedBytes += $pak.Length
      Remove-Item -LiteralPath $pak.FullName -Force -ErrorAction SilentlyContinue
      $removedLocales++
    }
  }
  if ($removedLocales -gt 0) {
    Write-Host ("  裁剪 Electron 语言包：移除 {0} 个，省下 {1} MB" -f $removedLocales, [math]::Round($savedBytes / 1MB, 1)) -ForegroundColor DarkGray
  }
}
# 应用代码直接打包为 resources\app.asar，官方自带的欢迎示例 default_app.asar 永远走不到且易引发目录文件锁
$defaultAsar = Join-Path $Out 'resources\default_app.asar'
if (Test-Path -LiteralPath $defaultAsar) {
  Remove-Item -LiteralPath $defaultAsar -Force -ErrorAction SilentlyContinue
}

# 核对自带 Node：低于 24.16.0 就是 libuv 缺陷版本，宁可出包失败
$prevRunAsNode = $env:ELECTRON_RUN_AS_NODE
$env:ELECTRON_RUN_AS_NODE = '1'
try { $nodeVer = (& $target -p "process.versions.node+'/'+process.versions.uv" 2>$null | Select-Object -First 1) }
finally { if ($null -eq $prevRunAsNode) { Remove-Item Env:\ELECTRON_RUN_AS_NODE -EA SilentlyContinue } else { $env:ELECTRON_RUN_AS_NODE = $prevRunAsNode } }
$nodeVer = "$nodeVer".Trim()
if ($nodeVer -notmatch '^(\d+)\.(\d+)\.(\d+)') { throw "读不出 Electron 自带的 Node 版本（得到「$nodeVer」）" }
$nv = [version]("{0}.{1}.{2}" -f $Matches[1], $Matches[2], $Matches[3])
if ($nv -lt [version]'24.16.0') { throw "Electron v$Version 自带 Node $nodeVer：低于 24.16.0，libuv 有 Windows 栈 cookie 缺陷（正式服闪退同款），换版本" }
Write-Host "  Electron v$Version（Node / libuv：$nodeVer）" -ForegroundColor DarkGray
