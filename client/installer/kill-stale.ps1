# Pre-install cleanup, run by the installer via PrepareToInstall.
#
# ASCII ONLY. PowerShell 5.1 reads a BOM-less .ps1 as ANSI (codepage 936 here),
# which mangles non-ASCII bytes and can swallow quotes/parens -> parse errors.
# Everything user-facing lives in main.cjs; this file stays English.
#
# Why this exists: any process still running out of the install dir keeps its
# image (and whatever else it has open) locked, and Inno then cannot overwrite
# it. Under /VERYSILENT /SUPPRESSMSGBOXES an Abort/Retry/Ignore prompt
# auto-answers **Abort**, so ONE locked file rolls the whole update back --
# silently. The app just restarts on the old version with no error anywhere
# (Hangzhou VPS: 2026-07-22 as "DeleteFile failed; code 5", 2026-07-26 as
# "updated but still the old shell").
#
# Kill strictly BY EXECUTABLE PATH under the install dir -- never by bare image
# name: a server-role box legitimately runs other node.exe processes (e.g. the
# host's own relay under a repo checkout) that must not be touched.
#
# That path filter is also why we must not enumerate a fixed name list (the old
# version only knew 'bridge-client' and 'node'). What actually holds files is
# usually a grandchild the agents spawned -- claude.exe, esbuild.exe (tsx keeps
# a long-lived service process), rg.exe, python -- and once its node parent is
# killed it is an orphan, so the shell's `taskkill /T` on the bridge process
# tree can no longer reach it.
#
# Exit code 3 (with the list in -BusyPath) means files are still locked by
# something we cannot stop. The installer then refuses to start, so nothing has
# been touched yet and the old version keeps working.
#
# -GuardPid switches to guard mode: while that setup process is installing, kill
# any shell the user launches from the install dir. A silent install shows
# nothing on screen, so people click the icon again; the half-replaced shell
# would then lock its own exe and force the install to abort.
param([string]$AppDir, [string]$LogPath, [string]$BusyPath, [int]$GuardPid, [string]$StopPath)
$ErrorActionPreference = 'SilentlyContinue'
if (-not $AppDir) { exit 0 }
$root = $AppDir.TrimEnd('\') + '\'
$lines = @()
function Note($text) { $script:lines += ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $text) }

# Get-Process hides Path for processes this user cannot open; Win32_Process
# reports ExecutablePath for all of them, which is what the filter needs.
function Get-Occupants($prefix) {
  Get-CimInstance Win32_Process |
    Where-Object {
      $_.ExecutablePath -and
      $_.ExecutablePath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)
    }
}

function Save-Log {
  if (-not $LogPath) { return }
  try {
    $dir = Split-Path -Parent $LogPath
    if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    # Append: a stuck client usually gets retried a few times, and the history
    # is more useful than only the last attempt.
    Add-Content -LiteralPath $LogPath -Value $lines -Encoding UTF8
  } catch {}
}

if ($GuardPid) {
  $stopDir = Split-Path -Parent $StopPath
  $deadline = (Get-Date).AddMinutes(30)
  while ((Get-Date) -lt $deadline) {
    $shells = @(Get-Process -Name 'bridge-client' |
      Where-Object { $_.Path -and $_.Path.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase) })
    # Look at the stop conditions AFTER taking the snapshot: everything in it was
    # started while setup was still installing. The other way round we could kill
    # the freshly installed shell that gets launched the moment setup is done.
    # Setup deletes its temp dir on exit, hence the check on the folder.
    if ((Test-Path -LiteralPath $StopPath) -or -not (Test-Path -LiteralPath $stopDir) -or -not (Get-Process -Id $GuardPid)) { break }
    foreach ($p in $shells) {
      Note ("guard: kill shell started during install, pid " + $p.Id)
      & taskkill /PID $p.Id /T /F 2>$null | Out-Null
    }
    Start-Sleep -Milliseconds 300
  }
  if ($lines.Count) { Save-Log }
  exit 0
}

# Mirrors what Inno needs in order to replace a file, without changing it. Asking
# for write fails on a mapped image (running exe, loaded dll); asking for delete
# fails on handles that share write but not delete (plain C fopen). Sharing
# everything ourselves keeps tolerant readers (indexers, antivirus) from counting
# as occupants. ACL errors are not our business here.
function Get-Busy($paths) {
  foreach ($p in $paths) {
    try {
      [System.IO.FileStream]::new($p, [System.IO.FileMode]::Open, [System.Security.AccessControl.FileSystemRights]'WriteData, Delete',
        [System.IO.FileShare]'ReadWrite, Delete', 8, [System.IO.FileOptions]::None).Close()
    }
    catch {
      # 32 sharing violation, 33 lock violation, 1224 user-mapped section
      if (@(32, 33, 1224) -contains ($_.Exception.GetBaseException().HResult -band 0xFFFF)) { $p }
    }
  }
}

$victims = @(Get-Occupants $root)
Note ("AppDir=" + $root + "  occupants=" + $victims.Count)
foreach ($p in $victims) {
  Note ("kill " + $p.ProcessId + " " + $p.ExecutablePath)
  # /T takes the whole tree (shell -> launcher -> bridge/harness/relay).
  & taskkill /PID $p.ProcessId /T /F 2>$null | Out-Null
}

# Handle release has inertia; confirm rather than assume. Anything still
# standing goes into the log -- a silent abort leaves no other trace.
Start-Sleep -Milliseconds 400
$left = @(Get-Occupants $root)
if ($left.Count) {
  Note ("STILL RUNNING (install will likely abort): " + (($left | ForEach-Object { "$($_.ProcessId) $($_.Name)" }) -join ', '))
} else {
  Note 'install dir is clear'
}

# Only what the package ships: user data that ended up next to it does not matter.
$shipped = @('desktop', 'agent', 'web-bridge', 'runtime', 'installer', 'app\src', 'app\public', 'app\node_modules',
  'app\package.json', 'app\package-lock.json', 'app\bridge-build.json', 'version.json') |
  ForEach-Object { Join-Path $root $_ } | Where-Object { Test-Path -LiteralPath $_ }
$busy = @()
if ($BusyPath -and $shipped) {
  $files = @(Get-ChildItem -LiteralPath $shipped -Recurse -File -Force)
  # A read-only file can be neither replaced nor deleted, so it would block every update.
  $files | Where-Object { $_.IsReadOnly } | ForEach-Object { $_.IsReadOnly = $false }
  $busy = @(Get-Busy ([string[]]@($files | ForEach-Object { $_.FullName })))
  # Antivirus scans let go within seconds; so does whatever a killed parent left behind.
  for ($i = 0; $busy.Count -and $i -lt 10; $i++) {
    Start-Sleep -Seconds 1
    foreach ($p in @(Get-Occupants $root)) { & taskkill /PID $p.ProcessId /T /F 2>$null | Out-Null }
    $busy = @(Get-Busy $busy)
  }
  if ($busy.Count) {
    $names = @($busy | ForEach-Object { $_.Substring($root.Length) })
    Note ("LOCKED (install refused, nothing changed): " + ($names -join ', '))
    try { [System.IO.File]::WriteAllText($BusyPath, (($names | Select-Object -First 5) -join "`r`n")) } catch {}
  }
}

Save-Log
$lines | ForEach-Object { Write-Output $_ }
if ($busy.Count) { exit 3 }
exit 0
