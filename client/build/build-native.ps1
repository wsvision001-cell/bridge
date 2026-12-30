<#
.SYNOPSIS
  使用本机 Visual Studio MSVC (cl.exe) 零外部依赖编译 desktop\win32-native.node。
#>
param(
  [string]$OutFile = ''
)

$ErrorActionPreference = 'Stop'
$ClientRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$SrcFile = Join-Path $ClientRoot 'desktop\native\win32_native.c'
if (-not $OutFile) { $OutFile = Join-Path $ClientRoot 'desktop\win32-native.node' }
$OutFile = [System.IO.Path]::GetFullPath($OutFile)

if (-not (Test-Path -LiteralPath $SrcFile)) {
  throw "找不到原生模块源码：$SrcFile"
}

$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$vcvars = ''
if (Test-Path -LiteralPath $vswhere) {
  foreach ($p in @(& $vswhere -products * -property installationPath)) {
    $cand = Join-Path "$p".Trim() 'VC\Auxiliary\Build\vcvars64.bat'
    if (Test-Path -LiteralPath $cand) { $vcvars = $cand; break }
  }
}
if (-not $vcvars) {
  foreach ($root in @(${env:ProgramFiles(x86)}, $env:ProgramFiles)) {
    if (-not $root) { continue }
    $hit = Get-ChildItem -LiteralPath (Join-Path $root 'Microsoft Visual Studio') -Recurse -Filter 'vcvars64.bat' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($hit) { $vcvars = $hit.FullName; break }
  }
}
if (-not $vcvars -or -not (Test-Path -LiteralPath $vcvars)) {
  throw '未找到安装了 VC++ 工具链的 Visual Studio (vcvars64.bat)'
}

$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("bridge-native-build-" + $PID)
New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
try {
  $outDir = Split-Path $OutFile -Parent
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
  $tmpOut = Join-Path $tmpDir 'win32-native.node'
  $batFile = Join-Path $tmpDir 'compile.cmd'
  $batLines = @(
    '@echo off',
    "call `"$vcvars`" >nul",
    'if errorlevel 1 exit /b 1',
    "cl.exe /nologo /O2 /MD /W3 /utf-8 /TC `"$SrcFile`" /Fo`"$tmpDir\win32_native.obj`" /LD /link /INCREMENTAL:NO /OPT:REF /OPT:ICF /OUT:`"$tmpOut`""
  )
  [System.IO.File]::WriteAllLines($batFile, $batLines, [System.Text.Encoding]::Default)
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $output = & cmd.exe /d /c $batFile 2>&1
    $exitCode = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
  }
  if ($exitCode -ne 0 -or -not (Test-Path -LiteralPath $tmpOut)) {
    throw "编译 win32-native.node 失败（exit=$exitCode）：`n$($output -join "`n")"
  }
  Copy-Item -LiteralPath $tmpOut -Destination $OutFile -Force
  $kb = [math]::Round((Get-Item -LiteralPath $OutFile).Length / 1KB, 1)
  Write-Host "  win32-native.node 编译完成（$kb KB）→ $OutFile" -ForegroundColor Green
} finally {
  Remove-Item -Recurse -Force -LiteralPath $tmpDir -ErrorAction SilentlyContinue
}
