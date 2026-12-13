# Build The Bridge offline apk: build frontend -> copy into android assets -> package with bundled toolchain.
# After frontend changes, rerun this and reinstall the apk to update the bundled UI. Data still talks to the PC.
#
# 签名（审查 D16）：有正式签名配置就出 release 包（正式签名、不可调试），否则照旧出 debug 签名包。签名配置按顺序找：
#   -Signing <文件>  >  环境变量 BRIDGE_ANDROID_SIGNING  >  <overlay>\android-signing\signing.properties
#   overlay 目录：-Overlay <目录>  >  环境变量 BRIDGE_OVERLAY_DIR  >  数据根 config.json 的 overlayDir
# overlay 只提供签名配置：前端（原版视觉资源 web/src/visuals/）都在本仓库，
# 私有版、公开版构建出同一套前端。
# 签名配置是 .properties（storeFile / storePassword / keyAlias / keyPassword / certSha256 / enabled），密钥库与口令只在
# 私有 overlay 里，不进本仓库。写了 enabled 且不是 true 的配置不用：从 overlay 自动找到的照旧出 debug 包（首发当天才切换），
# 显式给的直接报错。-DebugSign 强制 debug 签名。
# -AppIdSuffix .dev：包名加后缀（com.claudebridge.app.dev），能和官方包装在同一台手机上；这种包另起文件名，
# 服务端不会把它当正式更新发出去（runtime/apk-source.mjs 只认 ClaudeBridge(-offline)-<版本号>.apk）。
#
# 几个工作树可以同时出包（2026-12-04 起）：前端暂存目录按工作树分开（%TEMP%\bridge-apk-www-<工作树名>-<路径哈希>），
# 不再共用一个 %TEMP%\bridge-apk-www 互相删。每次出包在 %TEMP%\bridge-apk-builds\<同名>.json 写下这一包的状态
# （工作树、提交、版本号、进程号、building / done / failed），别的会话用 node scripts\release-status.mjs 一眼看到谁在出哪个号，
# 用不着为了「怕互踩」去等别人的包。
param(
  [string]$Signing = '',
  [string]$Overlay = '',
  [switch]$DebugSign,
  [string]$AppIdSuffix = ''
)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot   # 仓库根（本脚本就在仓库根）
$tc   = "$root\android\.toolchain"

# ── 这一包的身份与状态：暂存目录、状态文件都按工作树分开（名字 + 路径哈希，不同仓库同名也不撞）─────────────
$md5 = [System.Security.Cryptography.MD5]::Create()
$wtKey = (Split-Path $root -Leaf) + '-' + ([System.BitConverter]::ToString($md5.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($root.ToLowerInvariant()))) -replace '-', '').Substring(0, 6).ToLower()
$md5.Dispose()
$buildDir = Join-Path $env:TEMP 'bridge-apk-builds'
$buildState = Join-Path $buildDir "$wtKey.json"
# 提交号拿不到（没装 git、不是仓库）也照常出包，状态里留空
$wtCommit = ''; $wtDirty = $false
try {
  $wtCommit = [string]((& git -C $root rev-parse --short=8 HEAD 2>$null) | Select-Object -First 1)
  $wtDirty = [bool]((& git -C $root status --porcelain --untracked-files=no 2>$null) | Select-Object -First 1)
} catch {}
$buildInfo = [ordered]@{
  root      = $root
  commit    = $wtCommit
  dirty     = $wtDirty
  code      = (Select-String -Path "$root\src\config\versions.mjs" -Pattern 'APP_VERSION_CODE = (\d+)').Matches[0].Groups[1].Value
  suffix    = $AppIdSuffix   # 带后缀的是自己调试用的包，服务端不发、别的会话不用管它
  pid       = $PID
  startedAt = (Get-Date).ToString('o')
  state     = 'building'
}
function Write-BuildState([string]$state, [string]$extra = '') {
  $buildInfo.state = $state
  $buildInfo.updatedAt = (Get-Date).ToString('o')
  if ($extra) { $buildInfo.note = $extra }
  try {
    New-Item -ItemType Directory -Force -Path $buildDir | Out-Null
    [System.IO.File]::WriteAllText($buildState, ($buildInfo | ConvertTo-Json), (New-Object System.Text.UTF8Encoding($false)))
  } catch { Write-Warning "写不了出包状态 $buildState：$_" }
}
# 中途出错：状态记成 failed 再照常抛出
trap { Write-BuildState 'failed' ([string]$_); break }
Write-BuildState 'building'

# ── 更新日志要和 versions.mjs 对得上（设置 › 关于 › 更新日志读 src/config/changelog.json）：用别的办法升了号、
# 这一版没进更新日志的，别出包——脚本会写清楚怎么补（bump-version.mjs --adopt）
& node (Join-Path $root 'scripts/bump-version.mjs') --check
if ($LASTEXITCODE -ne 0) { throw '更新日志（src/config/changelog.json）和 versions.mjs 对不上，见上面的说明' }

# ── 签名配置（PowerShell 变量不分大小写：内部变量别和参数 $Signing 同名）──────────────────────────
function Read-SigningProps([string]$file) {
  $h = @{}
  foreach ($l in (Get-Content -LiteralPath $file -Encoding UTF8)) {
    if ($l -match '^\s*([A-Za-z0-9_.]+)\s*=\s*(.*?)\s*$') { $h[$Matches[1]] = $Matches[2] }
  }
  return $h
}
# 相对路径按 PowerShell 的当前位置转绝对路径（cd 之后再跑也对）。别用 [System.IO.Path]::GetFullPath：它按进程工作目录算，
# PS 5.1 的 Set-Location 不改进程工作目录，Test-Path 通过的文件到了 gradle 那边会变成另一个路径
function Get-AbsPath([string]$p) { $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($p) }

# ── 进包核对：gradle 合并资源有一套忽略规则（见 android/app/build.gradle 的 androidResources.ignoreAssetsPattern），
# 被它吞掉的文件不报错、只是悄悄不进包——v6.53 整个 www\app\_ov\（下划线开头的目录）就这样没进 apk，离线壳退回公开版外观。
# 这里打开最终 apk（zip）逐项比对：暂存目录（android\app\src\main\assets）里有、apk 的 assets/ 下没有的文件一律算缺，
# 外加 $Required（相对 assets/ 的路径）必须在包里。有缺就抛错并列出前若干个；全齐返回核对过的文件数。
# 只用 .NET 自带的 System.IO.Compression，不依赖外部 unzip。
function Assert-ApkAssets([string]$ApkPath, [string]$AssetsDir, [string[]]$Required = @()) {
  if (-not (Test-Path -LiteralPath $ApkPath -PathType Leaf)) { throw "找不到 apk：$ApkPath" }
  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $inApk = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
  # apk 的条目名是 UTF-8 字节，但打包器写中文文件名时不打 zip 的 UTF-8 标志（实测 claude-小人-*.svg 那几个）：
  # 不显式给编码，PS 5.1 会按系统代码页（936）解成乱码、误报缺失
  $zip = [System.IO.Compression.ZipFile]::Open($ApkPath, [System.IO.Compression.ZipArchiveMode]::Read, [System.Text.Encoding]::UTF8)
  try { foreach ($e in $zip.Entries) { [void]$inApk.Add($e.FullName) } } finally { $zip.Dispose() }
  $base = (Get-Item -LiteralPath $AssetsDir).FullName.TrimEnd('\')
  $missing = [System.Collections.Generic.List[string]]::new()
  $total = 0
  # -Force：隐藏属性的文件也算（gradle 不看 Windows 隐藏属性，进不进包只看忽略规则）
  foreach ($f in (Get-ChildItem -LiteralPath $base -Recurse -File -Force)) {
    $total++
    $rel = $f.FullName.Substring($base.Length + 1).Replace('\', '/')
    if (-not $inApk.Contains("assets/$rel")) { $missing.Add($rel) }
  }
  $absent = @($Required | Where-Object { $_ -and -not $inApk.Contains("assets/$_") })
  if ($missing.Count -eq 0 -and $absent.Count -eq 0) { return $total }
  $msg = New-Object System.Text.StringBuilder
  if ($missing.Count) {
    [void]$msg.AppendLine("apk 里缺 $($missing.Count)/$total 个暂存文件（暂存 $base → apk $ApkPath）。")
    # 按所在目录归拢，一眼看出是哪个目录整个被吞了（@() 包住：只有一组时 GroupInfo 自带的 Count 是组内条数，不是组数）
    $byDir = @($missing | Group-Object { if ($_ -match '^(.*)/[^/]*$') { $Matches[1] } else { '.' } } | Sort-Object Count -Descending)
    [void]$msg.AppendLine('  按目录：' + (($byDir | Select-Object -First 8 | ForEach-Object { "$($_.Name)/（$($_.Count)）" }) -join '，') + $(if ($byDir.Count -gt 8) { " 等 $($byDir.Count) 个目录" }))
    foreach ($m in ($missing | Select-Object -First 20)) { [void]$msg.AppendLine("    $m") }
    if ($missing.Count -gt 20) { [void]$msg.AppendLine("    ……另有 $($missing.Count - 20) 个") }
    [void]$msg.AppendLine('  多半是 gradle 的资源忽略规则吞了（点开头的文件/目录、版本库目录等）：对照 android/app/build.gradle 的 androidResources.ignoreAssetsPattern')
  }
  if ($absent.Count) { [void]$msg.AppendLine('apk 里缺必需文件：' + ($absent -join '，')) }
  throw $msg.ToString().TrimEnd()
}

# ── 私有 overlay：只从这里取签名配置 ─────────────────────────────────────────────────────────────
# 找法同服务端：-Overlay > 环境变量 BRIDGE_OVERLAY_DIR > 数据根 config.json 的 overlayDir（相对路径按数据根解析）。
$dataRoot = if ($env:BRIDGE_DATA_ROOT) { Get-AbsPath $env:BRIDGE_DATA_ROOT } else { $root }
$ov = ''
if ($Overlay) {
  $ov = Get-AbsPath $Overlay
  if (-not (Test-Path -LiteralPath $ov -PathType Container)) { throw "私有 overlay 目录不存在：$ov（参数 -Overlay）" }
} else {
  $od = $env:BRIDGE_OVERLAY_DIR
  if (-not $od) {
    $cfgFile = Join-Path $dataRoot 'config.json'
    if (Test-Path -LiteralPath $cfgFile) {
      try { $od = (Get-Content -LiteralPath $cfgFile -Raw -Encoding UTF8 | ConvertFrom-Json).overlayDir }
      catch { Write-Warning "读不了 $cfgFile 的 overlayDir，按没有 overlay 处理" }
    }
  }
  if ($od) {
    $ov = if ([System.IO.Path]::IsPathRooted($od)) { $od } else { Join-Path $dataRoot $od }
    $ov = Get-AbsPath $ov
    if (-not (Test-Path -LiteralPath $ov -PathType Container)) { Write-Warning "私有 overlay 目录不存在：$ov，按没有 overlay 处理"; $ov = '' }
  }
}
if ($ov) { Write-Host "[overlay] $ov（只取签名配置）" -ForegroundColor DarkGray }

$signFile = ''
$signFrom = ''
if (-not $DebugSign) {
  if ($Signing) { $signFile = Get-AbsPath $Signing; $signFrom = '参数 -Signing' }
  elseif ($env:BRIDGE_ANDROID_SIGNING) { $signFile = Get-AbsPath $env:BRIDGE_ANDROID_SIGNING; $signFrom = '环境变量 BRIDGE_ANDROID_SIGNING' }
  if ($signFile) {
    if (-not (Test-Path -LiteralPath $signFile -PathType Leaf)) { throw "签名配置不存在：$signFile（$signFrom）" }
    $sp = Read-SigningProps $signFile
    if ($sp.ContainsKey('enabled') -and $sp['enabled'] -ne 'true') { throw "签名配置里 enabled=$($sp['enabled'])，还没启用：$signFile" }
  } elseif ($ov) {
    $cand = Join-Path $ov 'android-signing\signing.properties'
    if (Test-Path -LiteralPath $cand -PathType Leaf) {
      $sp = Read-SigningProps $cand
      if ($sp['enabled'] -eq 'true') { $signFile = $cand; $signFrom = "私有 overlay（$ov）" }
      else { Write-Host "    私有 overlay 里有签名配置，但 enabled 不是 true（首发当天才切换）：这次照旧 debug 签名" -ForegroundColor DarkGray }
    }
  }
}
if ($AppIdSuffix -and $AppIdSuffix -notmatch '^(\.[a-z][a-z0-9_]*)+$') { throw "-AppIdSuffix 要像 .dev 这样：$AppIdSuffix" }
if ($signFile) { Write-Host "[签名] 正式签名：$signFrom" -ForegroundColor Cyan }
else { Write-Host '[签名] debug 签名（没有启用的正式签名配置）' -ForegroundColor DarkGray }

Write-Host '[1/4] building frontend (fresh, apk-only)...' -ForegroundColor Cyan
# 全新构建到临时目录专供 apk，不拷生产 public/app：那里因「构建即部署不打断旧页面」
# 积着最多 7 天的陈旧 hash 资产（web/vite.config.js emptyOutDir:false + pruneOldAssets），
# 整目录进包全是死 chunk——v4.36 实测 28.8MB vs 干净构建 14.6MB。BRIDGE_APK_OUT 让
# vite 输出改道并 emptyOutDir（见 vite.config.js），生产 public/app 完全不动。
$stage = Join-Path $env:TEMP "bridge-apk-www-$wtKey"
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
Push-Location "$root\web"
# 原版字体、动画、玻璃图层等由 vite 随前端收进产物的 assets/（web/src/visuals/），离线壳首帧就是原版外观。
try {
  $env:BRIDGE_APK_OUT = $stage
  npm run build
} finally {
  Remove-Item Env:\BRIDGE_APK_OUT -ErrorAction SilentlyContinue
  Pop-Location
}
if ($LASTEXITCODE -ne 0) { throw "frontend build failed (exit $LASTEXITCODE)" }
if (-not (Test-Path "$stage\index.html") -or -not (Test-Path "$stage\quick.html")) { throw "apk 前端构建产物不完整（$stage 缺 index.html/quick.html）" }

Write-Host '[2/4] copying frontend into android assets/www/app...' -ForegroundColor Cyan
$dst = "$root\android\app\src\main\assets\www\app"
if (Test-Path $dst) { Remove-Item $dst -Recurse -Force }
New-Item -ItemType Directory -Force -Path $dst | Out-Null
# $stage 保留到下次出包才清，方便核对「进包的到底是哪些文件」。
Copy-Item "$stage\*" $dst -Recurse -Force

# 已删除的两个 harness 嵌入页（deepseek / zhipu，10-22 连同免鉴权放行一起删了）不再进包。assets 目录不进 git、
# 跨次构建会留着：上一次拷进来的这里清掉。
foreach ($page in @('deepseek', 'zhipu')) {
  $pDst = "$root\android\app\src\main\assets\www\$page"
  if (Test-Path $pDst) { Remove-Item $pDst -Recurse -Force }
}
# 公开版出包（BRIDGE_EDITION=public）：过素材闸门——包里不能有第三方受版权素材（字体按 name 表、已知文件按内容哈希）。
if ($env:BRIDGE_EDITION -eq 'public') {
  & node "$root\scripts\public\asset-gate.mjs" --root "$root\android\app\src\main\assets\www" --mode dist
  if ($LASTEXITCODE -ne 0) { throw '素材闸门没过：apk 里有第三方受版权素材（清单见上）' }
}

Write-Host '[3/4] building apk with bundled toolchain...' -ForegroundColor Cyan
$env:JAVA_HOME        = "$tc\jdk17\jdk-17.0.19+10"
$env:GRADLE_USER_HOME = "$tc\ghome"
$env:ANDROID_HOME     = "$tc\sdk"
# 签名与包名后缀只交给这一次 gradle：口令留在签名配置文件里，不上命令行、不进日志（app/build.gradle 自己读文件）
$task = if ($signFile) { 'assembleRelease' } else { 'assembleDebug' }
$keep = @{ BRIDGE_ANDROID_SIGNING = $env:BRIDGE_ANDROID_SIGNING; BRIDGE_KEYSTORE = $env:BRIDGE_KEYSTORE; BRIDGE_APP_ID_SUFFIX = $env:BRIDGE_APP_ID_SUFFIX }
foreach ($k in $keep.Keys) { Remove-Item "Env:\$k" -ErrorAction SilentlyContinue }
if ($signFile) { $env:BRIDGE_ANDROID_SIGNING = $signFile }
if ($AppIdSuffix) { $env:BRIDGE_APP_ID_SUFFIX = $AppIdSuffix }
# clean is required: gradle incremental build can skip asset packaging as UP-TO-DATE, yielding an apk without the frontend.
# 输出经 cmd 重定向到日志文件而非继承本管道：gradle 冷启动会孵化常驻 daemon，daemon 若继承
# 了调用方的 stdout 管道句柄，外层任何"读到 EOF"的消费者（管道/捕获）都会等它退出而永久挂死
#（2026-06-11 实际踩坑：构建本体 1 分钟完成、外层挂 12 分钟）。文件句柄无此问题。
try {
  & cmd /c "`"$tc\gradle\gradle-8.7\bin\gradle.bat`" -p `"$root\android`" clean $task --console=plain > `"$root\gradle-build.log`" 2>&1"
} finally {
  foreach ($k in $keep.Keys) {
    if ($null -ne $keep[$k]) { Set-Item "Env:\$k" $keep[$k] } else { Remove-Item "Env:\$k" -ErrorAction SilentlyContinue }
  }
}
if ($LASTEXITCODE -ne 0) { Get-Content "$root\gradle-build.log" -Tail 25; throw "gradle build failed (exit $LASTEXITCODE)，完整日志见 gradle-build.log" }

Write-Host '[4/4] verifying + writing apk to repo root...' -ForegroundColor Cyan
$apk = if ($signFile) { "$root\android\app\build\outputs\apk\release\app-release.apk" } else { "$root\android\app\build\outputs\apk\debug\app-debug.apk" }
# 进包核对（公开版、私有版都做）：暂存 assets 里的每个文件都得在 apk 里，被打包规则吞掉的当场报错。
$needInApk = @()
$nAssets = Assert-ApkAssets $apk "$root\android\app\src\main\assets" $needInApk
Write-Host "    进包核对通过：assets 下 $nAssets 个文件全在 apk 里" -ForegroundColor DarkGray
$code = (Select-String -Path "$root\src\config\versions.mjs" -Pattern 'APP_VERSION_CODE = (\d+)').Matches[0].Groups[1].Value

# 一致性校验：gradle 现在从 versions.mjs 单源读版本号（build.gradle 构建期解析），
# 这里再用 aapt 验一遍打出来的 apk 实际 versionCode == versions.mjs——任何一环失灵
# （正则没抓到/缓存了旧值）都在发布前炸出来，而不是发出去陷入更新循环。
$aapt = "$tc\sdk\build-tools\34.0.0\aapt.exe"
if (Test-Path $aapt) {
  # 经 cmd 全量收输出再取首行——原生 exe 接 `| Select-Object -First` 会让下游提前断管，
  # aapt（badging 输出上千行）可能写满管道缓冲死锁（PS 5.1 隐患）。
  $badgingAll = @(cmd /c "`"$aapt`" dump badging `"$apk`" 2>nul")
  $badging = $badgingAll | Select-Object -First 1
  if ($badging -match "versionCode='(\d+)'") {
    $apkCode = $Matches[1]
    if ($apkCode -ne $code) { throw "versionCode 不一致：apk=$apkCode versions.mjs=$code —— 检查 build.gradle 的解析" }
    Write-Host "    versionCode 校验通过：$apkCode" -ForegroundColor DarkGray
  } else { Write-Warning 'aapt 没解析出 versionCode，跳过校验' }
  # 正式签名的包不可调试（插 USB 开了调试的人不能 run-as 读出 App 里存的令牌）
  if ($signFile -and ($badgingAll -match '^application-debuggable')) { throw '正式签名的包居然是可调试的——检查 app/build.gradle 的 release 构建类型' }
} else { Write-Warning "找不到 aapt（$aapt），跳过 versionCode 校验" }

# 正式签名：用 apksigner 核对证书指纹 = 签名配置里的 certSha256（防拿错 key 发出去，用户就得再重装一次）
if ($signFile) {
  $apksigner = "$tc\sdk\build-tools\34.0.0\apksigner.bat"
  if (-not (Test-Path $apksigner)) { throw "找不到 apksigner（$apksigner），没法核对正式签名" }
  $certs = @(cmd /c "`"$apksigner`" verify --print-certs `"$apk`" 2>&1")
  if ($LASTEXITCODE -ne 0) { $certs | Select-Object -Last 10; throw 'apksigner 校验没过' }
  $got = ''
  foreach ($l in $certs) { if ($l -match 'certificate SHA-256 digest:\s*([0-9a-fA-F]{64})') { $got = $Matches[1].ToLower(); break } }
  $want = ([string]((Read-SigningProps $signFile)['certSha256'])).ToLower()
  if (-not $got) { throw 'apksigner 没给出证书指纹' }
  if ($want -and $got -ne $want) { throw "证书指纹对不上：apk=$got 签名配置=$want" }
  Write-Host "    正式签名校验通过，证书 SHA-256：$got" -ForegroundColor DarkGray
}

# 带包名后缀的包（自己调试用）另起文件名，不动正式那几份，服务端也不会把它发出去
if ($AppIdSuffix) {
  $tag = $AppIdSuffix -replace '\.', '-'
  $out = "$root\ClaudeBridge$tag-offline-$code.apk"
  Copy-Item $apk $out -Force
  $kb = [math]::Round((Get-Item $out).Length / 1KB)
  Write-Host "[OK] done: $out ($kb KB，包名 com.claudebridge.app$AppIdSuffix，服务端不会发它)" -ForegroundColor Green
  $buildInfo.apk = $out
  Write-BuildState 'done'
  return
}

$out = "$root\ClaudeBridge-offline.apk"
Copy-Item $apk $out -Force
# 版本化副本：server 按当前 versionCode 优先 serve 它——发新版不覆盖正在被
# 下载的旧版文件（否则断点续传错位、下载卡死/包损坏）。
Copy-Item $apk "$root\ClaudeBridge-offline-$code.apk" -Force
# 版本化副本只留最近 3 个：server 只 serve 当前 versionCode 那份，更旧的纯属堆积
#（2026-09-30 清理前根目录攒了 340+ 个、4GB）。多留两份给回滚/核对；本次产物无论号大小都不删。
Get-ChildItem $root -Filter 'ClaudeBridge-offline-*.apk' |
  Where-Object { $_.BaseName -match '-(\d+)$' -and $Matches[1] -ne $code } |
  Sort-Object { [int]$_.BaseName.Split('-')[-1] } -Descending |
  Select-Object -Skip 2 | Remove-Item -Force
$kb = [math]::Round((Get-Item $out).Length / 1KB)
$buildInfo.apk = "$root\ClaudeBridge-offline-$code.apk"
Write-BuildState 'done'
Write-Host "[OK] done: $out + ClaudeBridge-offline-$code.apk ($kb KB)" -ForegroundColor Green
