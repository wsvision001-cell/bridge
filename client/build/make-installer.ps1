<#
.SYNOPSIS
  把 staging 打成单文件安装包。

.DESCRIPTION
  需要 Inno Setup 6（ISCC.exe）。没装的话：winget install JRSoftware.InnoSetup
#>
param(
  [string]$Stage = '',
  [string]$Iscc = '',
  # 发版说明：写进 dist\latest.json，客户端「设置 → 检查更新」直接显示给用户。
  # 每次发版改这里（或用 -Notes 覆盖）。
  [string]$Notes = '整套界面有了英文版（设置 → 通用 → 语言），桌面壳本身也跟着切：托盘、系统通知、对话框、启动页和配对向导都会变成英文，配对向导首屏可直接选语言。修好文件大量变动时客户端可能闪退。Claude：上架 Sonnet 5.5 与 Haiku 5.5；状态行显示正在做什么；回复完给出下一句输入建议（Tab 填入）；会话拖进另一个对话即引用；输入栏可勾选在新 git worktree 里开对话；用量弹层可一键压缩会话；被安全栅门拦下时改为「会话暂停」可继续。dimensio：子 agent 与工作流卡片重做、跑完保留；工作过程默认精简；记忆管理面板；可接本机 Strata 引擎；设置里填的厂商 key 重启不再丢。工作空间：上传重做（不再卡 0%、失败有提示）、下载分段并行；工作台侧栏能看全盘、地址栏显示完整路径；Markdown 编辑器向 Obsidian 看齐，支持插图与拖动缩放，外部改盘不会被自动保存覆盖。Vertex：上架 Nano Banana 2.1，四种媒体统一操作流程。界面：设置页按 iOS 27 重做，液态玻璃统一材质，代码块一键复制。',
  # 下载镜像（可留空）。客户端**先试镜像、再退回中继**——包放在家里主机上，客户端回源
  # 要经 cloudflared 隧道跨太平洋（实测 181KB/s），放一份到客户端能直连的地方能省掉整条路。
  # 支持模板：{file} {version} {sha256}。不传就读 build\mirrors.json（{"mirrors":[...]}）。
  # 镜像不需要被信任：清单与 sha256 走带令牌的中继，客户端下完校验，不符就换源。
  [string[]]$Mirrors = @(),
  # 出包目录。默认 client\dist = **发版**：中继按请求现读 dist\latest.json，写进去的那一刻所有客户端就看得到新版。
  # 只想验证安装包能不能打出来、不想推给客户端时，指到别处（latest.json 一起写到那儿，dist 不动）。
  [string]$OutDir = '',
  # 公开发版仓库（publish-github.mjs 的 --repo，两边要一致）。安装包里随包走的扩展清单（installer\modules.json）
  # 只用这个仓库的 GitHub 下载地址做镜像，不带 build\mirrors.json 里的对象存储——见下面「功能扩展离线包」。
  [string]$ReleaseRepo = 'Wode44398/bridge',
  # 同一份安装脚本刚跑过覆盖升级回归、只是重打一次包时用
  [switch]$SkipUpgradeTest
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'mirrors.ps1')
$ClientRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$Dist = if ($OutDir) { [System.IO.Path]::GetFullPath($OutDir) } else { Join-Path $ClientRoot 'dist' }
New-Item -ItemType Directory -Force -Path $Dist | Out-Null
# 与 stage.ps1 的默认输出保持一致（为什么不在 vault 里，见那边的注释）。
if (-not $Stage) { $Stage = Join-Path $env:LOCALAPPDATA 'bridge-client-build\stage' }

if (-not (Test-Path (Join-Path $Stage 'version.json'))) {
  throw "找不到 staging（$Stage）。先跑： powershell -File build\stage.ps1"
}

# staging 可以直接拿来做烟雾测试，但 bridge/harness 会在里面落运行时状态。
# 这些文件可能包含本机 access token、设备令牌和 provider 配置，绝不能进安装包。
# 2026-10-21 起 staging 分 app-core（始终安装）与 app-server（可选的本机服务端），两边都查。
$appArtifacts = @(
  'config.json',
  'harness\.env',
  '.outbox',
  'agy-calls',
  'agy-history',
  'codex-history',
  'media',
  'office-cache',
  'thumb-cache',
  'uploads',
  'vertex-history',
  # 设备通道的本机状态：devices.json 等同凭据（设备令牌哈希），device-forwards.json 是能力 URL 表
  'devices.json',
  'device-forwards.json',
  'logs'
)
$runtimeArtifacts = @(foreach ($root in @('app-core', 'app-server')) { foreach ($a in $appArtifacts) { "$root\$a" } })
$dirty = @($runtimeArtifacts | Where-Object { Test-Path -LiteralPath (Join-Path $Stage $_) })
if ($dirty.Count) {
  throw "staging 含运行时/敏感文件，拒绝打包：$($dirty -join ', ')。重新运行 build\stage.ps1 生成干净目录。"
}
# 第三方专有二进制不进安装包（开源路线 2.2 / N6）：Claude Code 可执行文件（SDK 平台包里的 claude.exe）首启由服务端去拿，
# Codex 的 codex.exe / rg.exe 只随 Codex 扩展离线包走。旧 staging（stage.ps1 改版前出的）里还带着的话拒绝打包。
# （-Include 配 -LiteralPath 在 Windows PowerShell 5.1 里不生效，按名字自己筛）
$bundledBins = @(Get-ChildItem -LiteralPath $Stage -Recurse -File -EA SilentlyContinue |
  Where-Object { @('claude.exe', 'codex.exe', 'rg.exe') -contains $_.Name -or $_.Name -like 'codex-*.exe' } |
  ForEach-Object { $_.FullName.Substring($Stage.TrimEnd('\').Length + 1) })
$bundledBins += @(Get-ChildItem -LiteralPath $Stage -Recurse -Directory -Filter 'claude-agent-sdk-*' -EA SilentlyContinue |
  ForEach-Object { $_.FullName.Substring($Stage.TrimEnd('\').Length + 1) })
if ($bundledBins.Count) {
  throw "staging 里有不该随安装包分发的第三方可执行文件，拒绝打包：$($bundledBins -join ', ')。重新运行 build\stage.ps1。"
}
$version = (Get-Content (Join-Path $Stage 'version.json') -Raw | ConvertFrom-Json).version

# 找 ISCC
if (-not $Iscc) {
  $candidates = @(
    "$env:ProgramFiles(x86)\Inno Setup 6\ISCC.exe",
    "$env:ProgramFiles\Inno Setup 6\ISCC.exe",
    "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe"
  )
  $Iscc = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
}
if (-not $Iscc) {
  $cmd = Get-Command ISCC.exe -ErrorAction SilentlyContinue
  if ($cmd) { $Iscc = $cmd.Source }
}
if (-not $Iscc) {
  throw "找不到 Inno Setup 的 ISCC.exe。装它： winget install JRSoftware.InnoSetup"
}

# 安装包脚本要引用图标，staging 里得有一份。
$installerStage = Join-Path $Stage 'installer'
New-Item -ItemType Directory -Force -Path $installerStage | Out-Null
$ico = Join-Path $ClientRoot 'installer\assets\bridge-client.ico'
if (Test-Path $ico) { Copy-Item $ico $installerStage -Force }

# 功能扩展离线包（build\pack-modules.mjs 出在 dist\modules\）：同一个打包号才算数，镜像按各自的文件名与哈希展开。
# 打包前就定下来，派两处用场：
#   · 并进 dist\latest.json —— 客户端更新时顺带把已装的扩展换成这一版（中继 /client/module?id= 兜底下载）；
#   · 写进 staging 的 installer\modules.json 随安装包走（S10-2）—— 装了本机服务端时 StageServerDist 把它并进
#     data\client-dist\latest.json，本机服务端就知道这一版的扩展包在哪、sha256 是多少，扩展中心 / 向导可据此下载校验。
# 两处镜像口径不同：dist\latest.json 只经中继发给已登记的设备，可以带 mirrors.json 里的私有对象存储；安装包是公开发的
# （GitHub release 谁都能下），里面那份和 publish-github.mjs 的公开版 latest.json 同一口径——镜像只留
# https://github.com/<ReleaseRepo>/releases/download/v<version>/<file>（与 publish-github 的 assetUrl 同一算法）。
# 否则任何下到安装包的人都能拿到对象存储直链（路径里带 sha256 就是为了不让人猜到），第三方本机服务端的客户端更新扩展时
# 也会先直连它——流量记在发版方的对象存储账上。
# 单行 {"buildId":…,"modules":{…}}：安装器的 Pascal 脚本按字符串拼进清单，不解析 JSON。
$stageBuild = (Get-Content (Join-Path $Stage 'version.json') -Raw | ConvertFrom-Json).buildId
# 出包渠道（stage.ps1 写进 stage-meta.json：BRIDGE_EDITION=public 为公开版，否则私有版；旧 staging 没写的按私有版）。
# 写进 dist\latest.json，publish-github.mjs 只放行 public 的往公开 Release 发。
$stageEdition = 'private'
$stageMetaFile = Join-Path $Stage 'stage-meta.json'
if (Test-Path -LiteralPath $stageMetaFile) {
  try { $e = (Get-Content -LiteralPath $stageMetaFile -Raw -Encoding UTF8 | ConvertFrom-Json).edition; if ($e -eq 'public') { $stageEdition = 'public' } } catch {}
}
$modsFile = Join-Path $ClientRoot 'dist\modules\modules.json'
$stageMods = Join-Path $installerStage 'modules.json'
# 上一次出包留在 staging 里的那份别带进这次（这次可能没有离线包，或打包号对不上）
if (Test-Path -LiteralPath $stageMods) { Remove-Item -LiteralPath $stageMods -Force }
$modules = $null
if ($stageBuild) {
  if (Test-Path $modsFile) {
    $mods = Get-Content $modsFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $modsEdition = if ($mods.edition -eq 'public') { 'public' } else { 'private' }
    if ($mods.buildId -eq $stageBuild -and $modsEdition -ne $stageEdition) {
      throw "dist\modules 的离线包是 $modsEdition 版、staging 是 $stageEdition 版：同一次出包两边要一致（BRIDGE_EDITION=public 或都不设），重跑 pack-modules.mjs"
    }
    if ($mods.buildId -eq $stageBuild) {
      foreach ($mp in $mods.modules.PSObject.Properties) {
        $mm = Resolve-Mirrors -Templates $Mirrors -MirrorFile (Join-Path $PSScriptRoot 'mirrors.json') `
          -FileName $mp.Value.file -Version $version -Sha256 $mp.Value.sha256 -Quiet
        if ($mm.Count) { $mp.Value | Add-Member -NotePropertyName mirrors -NotePropertyValue @($mm) -Force }
      }
      $modules = $mods.modules
      # 安装包里那份：深拷贝后镜像换成公开仓库的下载地址（$modules 本身留给 dist\latest.json，照旧带 mirrors.json 展开的）
      $publicMods = $modules | ConvertTo-Json -Depth 6 -Compress | ConvertFrom-Json
      foreach ($mp in $publicMods.PSObject.Properties) {
        $gh = "https://github.com/$ReleaseRepo/releases/download/v$version/$([uri]::EscapeDataString($mp.Value.file))"
        $mp.Value | Add-Member -NotePropertyName mirrors -NotePropertyValue @($gh) -Force
      }
      $stageManifest = [ordered]@{ buildId = $stageBuild; modules = $publicMods } | ConvertTo-Json -Depth 6 -Compress
      [System.IO.File]::WriteAllText($stageMods, $stageManifest, (New-Object System.Text.UTF8Encoding($false)))
      Write-Host ("  功能扩展离线包：{0}（清单已写进安装包，镜像只用 github.com/{1}）" -f (@($mods.modules.PSObject.Properties.Name) -join ', '), $ReleaseRepo) -ForegroundColor Cyan
    } else {
      Write-Warning "dist\modules 里的离线包是另一次打包的（$($mods.buildId)），没并进清单——先跑 node build\pack-modules.mjs"
    }
  } else {
    Write-Warning '没有功能扩展离线包（dist\modules\modules.json）——客户端更新时不会顺带更新扩展'
  }
}

# 覆盖升级的回归（约一分半）：装到一半失败必须能回到完整的旧版。装坏了用户自己修不了，所以每次出包都跑
$upgradeTest = Join-Path $ClientRoot 'installer\upgrade.test.mjs'
if (-not $SkipUpgradeTest -and (Test-Path -LiteralPath $upgradeTest)) {
  Write-Host "`n  覆盖升级回归" -ForegroundColor Cyan
  # 告诉它用哪个 ISCC：它自己找不到时会跳过，跳过也算通过
  $env:BRIDGE_ISCC = $Iscc
  try { & node --test --test-reporter=spec $upgradeTest } finally { Remove-Item Env:\BRIDGE_ISCC -EA SilentlyContinue }
  if ($LASTEXITCODE) { throw '安装器的覆盖升级回归没过，不出包' }
}

Write-Host "`n  用 $Iscc 打包 $version" -ForegroundColor Cyan
# StageDir 必须一起传：.iss 里它有 #ifndef 兜底（..\dist\stage），不传的话
# -Stage 指到别处只影响本脚本的校验，ISCC 仍旧打默认目录——打出来的包不是你验的那份。
# 发行渠道身份（产品名 / AppUserModelID）跟 exe 版本信息、壳读的 version.json 同一个来源（stage.ps1 写的），
# 快捷方式上的名字和 ID 才对得上——对不上任务通知会静默发不出来。老 staging 没这两项就用 .iss 的兜底值。
$stageVer = Get-Content (Join-Path $Stage 'version.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$brandDefs = @()
if ($stageVer.productName) { $brandDefs += "/DAppDisplayName=$($stageVer.productName)" }
if ($stageVer.appUserModelId) { $brandDefs += "/DAppUserModelId=$($stageVer.appUserModelId)" }
& $Iscc "/DAppVersion=$version" "/DStageDir=$($Stage.TrimEnd('\'))" @brandDefs "/O$Dist" (Join-Path $ClientRoot 'installer\bridge-client.iss')
if ($LASTEXITCODE) { throw "Inno Setup 失败（$LASTEXITCODE）" }

$out = Join-Path $Dist "bridge-client-setup-$version.exe"
if (Test-Path $out) {
  $mb = [math]::Round((Get-Item $out).Length / 1MB, 1)
  # 中继按请求读取 latest.json，因此出包完成后无需重启服务，客户端设置页立刻能看到新版。
  # 哈希由桌面壳下载完成后强校验；不匹配绝不拉起安装器。
  # 某些独立 PowerShell 环境未自动加载 Get-FileHash，直接用 .NET 流式计算。
  $hashStream = [System.IO.File]::OpenRead($out)
  $hashEngine = [System.Security.Cryptography.SHA256]::Create()
  try { $sha = ([System.BitConverter]::ToString($hashEngine.ComputeHash($hashStream))).Replace('-', '').ToLowerInvariant() }
  finally { $hashEngine.Dispose(); $hashStream.Dispose() }
  $fileName = [System.IO.Path]::GetFileName($out)
  # 镜像清单：命令行 -Mirrors 优先，否则读 build\mirrors.json（解析与自检见 mirrors.ps1）。
  $mirrorUrls = Resolve-Mirrors -Templates $Mirrors -MirrorFile (Join-Path $PSScriptRoot 'mirrors.json') `
    -FileName $fileName -Version $version -Sha256 $sha

  $latest = [ordered]@{
    version = $version
    builtAt = (Get-Date).ToString('o')
    file = $fileName
    size = (Get-Item $out).Length
    sha256 = $sha
    downloadPath = '/client/download'
    notes = $Notes
    edition = $stageEdition
  }
  # 空数组也别写进去：清单里出现 "mirrors": [] 只会让人以为配过。
  if ($mirrorUrls.Count) { $latest['mirrors'] = @($mirrorUrls) }
  # 功能扩展离线包：打包前已按打包号核对、展开好镜像（见上面 $modules）
  if ($stageBuild) {
    $latest['buildId'] = $stageBuild
    if ($modules) { $latest['modules'] = $modules }
  }
  [System.IO.File]::WriteAllText((Join-Path $Dist 'latest.json'), ($latest | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "`n  安装包： $out（$mb MB）" -ForegroundColor Green
  Write-Host "  SHA-256： $sha"
  Write-Host "  拷到目标电脑双击即可，不需要管理员权限。"
  if ($mirrorUrls.Count) {
    Write-Host "`n  镜像（客户端优先走这里，失败自动退回中继）：" -ForegroundColor Cyan
    foreach ($u in $mirrorUrls) { Write-Host "    $u" }
    Write-Host "  ⚠ 还没传上去：跑 node build\publish-mirror.mjs（传完它会以匿名身份验一遍）。" -ForegroundColor Yellow
    Write-Host "    不传也不会坏——客户端白试一轮就退回中继，只是慢。" -ForegroundColor DarkGray
  }
} else {
  Write-Warning "ISCC 说成功了，却找不到 $out"
}
