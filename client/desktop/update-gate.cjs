'use strict';
//
// 更新不把自己踢下线（开源路线 S1-5 / 产品审查 2.8、G12）的纯逻辑：不碰 electron，可单测（update-gate.test.cjs）。
//
// 以前的 installUpdate：先 taskkill 硬杀本机服务端（所有人正在跑的对话当场断），再起 /VERYSILENT 安装器，450ms 后壳自己退出；
// 安装器 RestartApplications=no、[Run] 带 skipifsilent，装完谁也不拉起——人在外面顺手一升级，服务器从此回不来。现在：
//   ① 这台电脑托管着本机服务端时，先问服务端：没有在跑的轮就直接装；有就进入「空闲时更新」——壳以 reason:'update' 请求服务端的
//      「空闲时重启」（src/runtime/service-control.mjs），服务端等所有人的轮跑完、排空 dimensio、推一条 server.restart 给所有设备，
//      再以 75 退出；壳接住这次退出去跑安装器（main.cjs 的 installUpdate / beginServerHandoff）。可取消，也可选「立即更新（会中断）」。
//   ② 安装器不再由壳直接起：壳起一个 PowerShell 小助手（relaunchHelper，两层，原因见那里），它等壳真正退出后才跑安装器、
//      写回执、再把壳拉起来（--hidden：托盘待命，本机服务端随壳一起回来）。壳到点还没退就不装。
//   ③ 远程下发的更新（控制台「设备」→ client.update）：托管着本机服务端的电脑只走「空闲时更新 + 自动回来」；用临时地址时直接拒绝
//      （服务端一重启快速隧道就换地址，远程连着的人连不回来）。
//   ④ 临时地址下，用户在本机点更新 / 重新配置前也先弹确认，说清地址会变。
//
// 文案：本模块自带英文（UPDATE_EN，键 = 中文原文，与 i18n-en.cjs 同一套约定）。i18n-en.cjs 里有同名键时以它为准，
// 以后并进去也不用改调用方。main.cjs 里本线新增的界面文案都经 ut() 走这里。

const fs = require('node:fs');
const path = require('node:path');
const i18n = require('./i18n.cjs');

const UPDATE_EN = {
  '更新 {name}': 'Update {name}',
  '现在有 {n} 个对话在跑': { one: '{n} conversation is running right now', other: '{n} conversations are running right now' },
  '此电脑正在作为 Bridge 服务器运行': 'This computer is running as a Bridge server',
  '「空闲后自动更新」：等这些对话都跑完再装，装完服务端自动回来，手机和网页会自己重连。「立即更新」会打断它们（记录会保留，可以接着问）。':
    '“Update when idle” waits for these conversations to finish, then installs. The server comes back on its own afterwards, and phones and browsers reconnect automatically. “Update now” interrupts them (the history is kept, so they can pick up where they left off).',
  '装更新时服务端会停一两分钟，装完自动回来，手机和网页会自己重连。':
    'The server stops for a minute or two while the update installs, then comes back on its own. Phones and browsers reconnect automatically.',
  '这台服务端用的是临时地址：更新后会换新地址，在外面的手机要回家连上同一个 Wi-Fi 才能自动更新地址。':
    'This server uses a temporary URL. After the update it gets a new one, and phones away from home only pick it up once they’re back on the same Wi‑Fi.',
  '空闲后自动更新': 'Update when idle',
  '立即更新（会中断）': 'Update now (interrupts)',
  '继续更新': 'Update',
  '取消': 'Cancel',
  '重新配置本机服务端': 'Reconfigure the local server',
  '重新配置会重启服务端': 'Reconfiguring restarts the server',
  '现在有 {n} 个对话在跑，重新配置会打断它们（记录会保留，可以接着问）。': {
    one: '{n} conversation is running right now. Reconfiguring interrupts it (the history is kept, so it can pick up where it left off).',
    other: '{n} conversations are running right now. Reconfiguring interrupts them (the history is kept, so they can pick up where they left off).',
  },
  '这台服务端用的是临时地址：重新配置后服务端会重启并换新地址，在外面的手机要回家连上同一个 Wi-Fi 才能自动更新地址。':
    'This server uses a temporary URL. Reconfiguring restarts the server with a new URL, and phones away from home only pick it up once they’re back on the same Wi‑Fi.',
  '继续': 'Continue',
  '已取消：服务端照旧按原配置运行。': 'Canceled. The server keeps running with its current settings.',
  '该电脑托管的 Bridge 服务端使用临时地址，更新后地址将变化，远程连接的手机与网页将无法重新连接。请在该电脑上更新，或先改用固定地址。':
    'This computer hosts the Bridge server on a temporary URL. Updating changes the URL, so remotely connected phones and browsers can’t reconnect. Update on this computer, or switch to a fixed URL first.',
  '等待 30 分钟后仍有对话在运行，本次未安装更新。请在空闲时再次点击「一键更新」，或选择「立即更新」。':
    'Conversations were still running after 30 minutes, so the update wasn’t installed. Click “Update” again when idle, or choose “Update now”.',
  '服务端已取消等待，本次未安装更新。': 'The wait was canceled on the server, so the update wasn’t installed.',
  '已取消等待，本次未安装更新。': 'Stopped waiting. The update wasn’t installed.',
  '服务端未接受「空闲后自动更新」，本次未安装更新。可选择「立即更新」。':
    'The server didn’t accept “Update when idle”, so the update wasn’t installed. You can choose “Update now” instead.',
  '服务端无响应，本次未安装更新。请稍后再次点击「一键更新」。': 'The server didn’t respond, so the update wasn’t installed. Click “Update” again in a moment.',
  '已下载的更新文件丢失，可能已被杀毒软件隔离。本次未安装更新，服务端将照常重启。':
    'The downloaded update is missing. Antivirus software may have quarantined it. The update wasn’t installed, and the server will restart as usual.',
  '安装程序启动失败，本次未安装更新。': 'The installer couldn’t start, so the update wasn’t installed.',
  '服务端正在退出以安装更新，无法取消。': 'The server is already shutting down to install the update, so this can’t be canceled.',
  '该电脑已在等待对话完成后安装更新': 'This computer is already waiting for conversations to finish before installing an update',
  '该电脑正在下载或安装更新': 'This computer is already downloading or installing an update',
  '已更新到 {version}': 'Updated to {version}',
  '本机服务端已经回来了，手机和网页会自己重连。': 'The local server is back. Phones and browsers reconnect automatically.',
  '{name} 已更新到新版本。': '{name} is up to date.',
  '安装程序退出码 {code}：{why}': 'Installer exit code {code}: {why}',
  '安装程序没能启动，或另一个安装程序正在运行': 'the installer couldn’t start, or another installer is already running',
  '安装被取消': 'the installation was canceled',
  '安装前的准备失败（多半是有程序占着安装目录，或磁盘空间不足）': 'preparing to install failed (most likely something is holding files in the install folder, or the disk is low on space)',
  '安装中途出错': 'the installation failed partway',
  '安装中途被取消，或有文件被其他程序占用': 'the installation was canceled partway, or a file was in use by another program',
  '安装程序被结束了': 'the installer was terminated',
  '壳没能按时退出，没有装': 'the app didn’t exit in time, so nothing was installed',
};

function fill(s, p) {
  if (!p) return s;
  return String(s).replace(/\{(\w+)\}/g, (m, k) => (p[k] === undefined || p[k] === null ? m : String(p[k])));
}
function pick(v, p) {
  if (typeof v === 'string') return v;
  const n = Number(p?.n ?? p?.count);
  return (n === 1 ? v.one : v.other) ?? v.other ?? v.one ?? '';
}
/** 本线的翻译：中文原样（填占位）；英文先查 i18n-en.cjs，再查本模块的 UPDATE_EN。 */
function ut(zh, p) {
  if (i18n.isEn()) {
    const v = i18n.EN[zh] !== undefined ? i18n.EN[zh] : UPDATE_EN[zh];
    if (v !== undefined) return fill(pick(v, p), p);
  }
  return fill(zh, p);
}

const INSTALL_CHOICE = Object.freeze({ IDLE: 'idle', NOW: 'now', CANCEL: 'cancel' });
// 等空闲装更新最多等多久：与服务端 IDLE_WAIT_MAX 一致（服务端到点自己放弃并推 expired）
const IDLE_WAIT_MAX_MS = 30 * 60_000;

const temporaryNote = () => ut('这台服务端用的是临时地址：更新后会换新地址，在外面的手机要回家连上同一个 Wi-Fi 才能自动更新地址。');

/**
 * 在本机点「一键更新」时要不要先问、问什么（只对托管着本机服务端的电脑调）。
 *   live：服务端此刻在跑的轮数（所有人的）；temporary：公网访问用的是快速隧道（临时地址）。
 * 返回 null = 不用问，直接走「空闲时更新」（没有在跑的轮时服务端立刻排空退出）；
 * 否则 { options（dialog.showMessageBox 的参数）, choices（按钮下标 → INSTALL_CHOICE） }。
 */
function installPrompt({ name = '', live = 0, temporary = false } = {}) {
  const n = Math.max(0, Number(live) || 0);
  if (!n && !temporary) return null;
  if (n) {
    let detail = ut('「空闲后自动更新」：等这些对话都跑完再装，装完服务端自动回来，手机和网页会自己重连。「立即更新」会打断它们（记录会保留，可以接着问）。');
    if (temporary) detail += '\n\n' + temporaryNote();
    return {
      options: {
        type: 'warning',
        title: ut('更新 {name}', { name }),
        message: ut('现在有 {n} 个对话在跑', { n }),
        detail,
        buttons: [ut('空闲后自动更新'), ut('立即更新（会中断）'), ut('取消')],
        defaultId: 0,
        cancelId: 2,
        noLink: true,
      },
      choices: [INSTALL_CHOICE.IDLE, INSTALL_CHOICE.NOW, INSTALL_CHOICE.CANCEL],
    };
  }
  return {
    options: {
      type: 'question',
      title: ut('更新 {name}', { name }),
      message: ut('此电脑正在作为 Bridge 服务器运行'),
      detail: ut('装更新时服务端会停一两分钟，装完自动回来，手机和网页会自己重连。') + '\n\n' + temporaryNote(),
      buttons: [ut('继续更新'), ut('取消')],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    },
    choices: [INSTALL_CHOICE.IDLE, INSTALL_CHOICE.CANCEL],
  };
}

/**
 * 「重新配置」本机服务端前要不要问（重新配置 = 停掉旧实例、按新配置拉起：在跑的轮会断，快速隧道会换地址）。
 * 返回 null = 不用问；否则 dialog 参数，按钮 0 = 继续、1 = 取消（有轮在跑时默认取消）。
 */
function reconfigurePrompt({ live = 0, temporary = false } = {}) {
  const n = Math.max(0, Number(live) || 0);
  if (!n && !temporary) return null;
  const parts = [];
  if (n) parts.push(ut('现在有 {n} 个对话在跑，重新配置会打断它们（记录会保留，可以接着问）。', { n }));
  if (temporary) parts.push(ut('这台服务端用的是临时地址：重新配置后服务端会重启并换新地址，在外面的手机要回家连上同一个 Wi-Fi 才能自动更新地址。'));
  return {
    type: n ? 'warning' : 'question',
    title: ut('重新配置本机服务端'),
    message: ut('重新配置会重启服务端'),
    detail: parts.join('\n\n'),
    buttons: [ut('继续'), ut('取消')],
    defaultId: n ? 1 : 0,
    cancelId: 1,
    noLink: true,
  };
}

/**
 * 远程下发的更新（设备通道 op client.update）怎么处理：
 *   hosting：这台电脑托管着正在跑的本机服务端；temporary：它用的是临时地址。
 *   → { action: 'refuse', reason } | { action: 'idle' }（等空闲、装完自动回来）| { action: 'now' }（不托管服务端：照旧直接装）
 */
function remoteDecision({ hosting = false, temporary = false } = {}) {
  if (!hosting) return { action: 'now' };
  if (temporary) return { action: 'refuse', reason: ut('该电脑托管的 Bridge 服务端使用临时地址，更新后地址将变化，远程连接的手机与网页将无法重新连接。请在该电脑上更新，或先改用固定地址。') };
  return { action: 'idle' };
}

// Inno Setup 的退出码（https://jrsoftware.org/ishelp/topic_setupexitcodes.htm）→ 人话
function installerExitText(code) {
  const c = Number(code);
  const why = {
    1: ut('安装程序没能启动，或另一个安装程序正在运行'),
    2: ut('安装被取消'),
    3: ut('安装前的准备失败（多半是有程序占着安装目录，或磁盘空间不足）'),
    4: ut('安装中途出错'),
    // 静默安装撞上被占用的文件时，「中止 / 重试 / 忽略」自动选中止，也是 5
    5: ut('安装中途被取消，或有文件被其他程序占用'),
    6: ut('安装程序被结束了'),
    7: ut('安装前的准备失败（多半是有程序占着安装目录，或磁盘空间不足）'),
    8: ut('安装前的准备失败（多半是有程序占着安装目录，或磁盘空间不足）'),
    [-2]: ut('壳没能按时退出，没有装'),
  }[c];
  return why ? ut('安装程序退出码 {code}：{why}', { code: c, why }) : '';
}

// PowerShell 单引号字面量：' → ''（其余字符原样，包括中文与空格——脚本落成带 BOM 的 UTF-8 .ps1，不经命令行转义）
const psq = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const safeVersion = (v) => String(v || '').replace(/[^\w.+-]/g, '').slice(0, 40);

/**
 * 装更新的小助手：返回 { file, args, script, outer, dir, innerPath, outerPath, marker, cancel }。调用方先 writeHelperFiles(h)
 * （两段脚本落成 .ps1、清掉上次的标记），再 spawn(file, args, { windowsHide, stdio:'ignore' })（**不要** detached），等它退出：
 *   退出码 0 = 内层确实跑起来了（写下了启动标记 marker）；非 0 = 没起来（被执行策略 / 杀软拦了、起得太慢），调用方退回老路，
 *   并写 cancel 标记——内层万一晚到，看见它就不装、不拉，免得和老路直接起的安装器撞车。
 * 为什么分两层（2026-10-22 实测）：
 *   · 不 detached 的子进程被 libuv 放进「父进程一退就全杀」的 job，壳一退它就没了；
 *   · detached 的 PowerShell 5.1 没有控制台，脚本根本不跑（直接、加不加 -WindowStyle 都一样）；
 *   · 所以外层（有隐藏控制台的普通子进程）只做一件事：Start-Process -WindowStyle Hidden 另起内层，等它报到就退出。libuv 的
 *     job 带 SILENT_BREAKAWAY_OK，孙进程不进那个 job，壳退了内层照样跑完。
 * 为什么是 -File 而不是 -EncodedCommand（10-22 审查）：隐藏窗口 + base64 编码命令（还套两层）正是 Defender ASR「可能经过混淆的
 *   脚本」、火绒 / 360 拦截的典型特征。落成明文 .ps1 跑，杀软看得到内容。代价是组策略强制了执行策略（AllSigned 等）的机器上
 *   -File 会被拒——那时外层起不来或等不到报到，都以非 0 退出，壳照样退回老路，不会出现「壳退了、却没人装也没人拉」。
 * 内层（script）：
 *   waitPid：等这个进程（壳自己）退出再装；等 waitMs 还在就不装（写回执 exit=-2）——壳还占着安装目录里的文件，硬装只会被
 *            安装器的 kill-stale 按 /T 杀掉整棵树（壳卡在退出里的那些子进程一起），或者撞上占用中止，还不如下次再来。
 *   installer / installerArgs：安装器与参数（一整串，路径带引号由调用方拼好）。
 *   receipt：装完写 {"exit":<退出码>,"version":"…","at":"…"}（壳下次启动对账用，见 readReceipt）。看见 cancel 标记时记 -3、不装。
 *   relaunch：{ exe, args[] } 装完拉起谁；不给就不拉。
 *   dir：两段脚本与标记放哪（壳的 updates 目录：在数据目录里，覆盖安装碰不到）。startWaitMs：外层最多等内层报到多久。
 * 脚本只用 ASCII 关键字，路径进单引号字面量；文件带 BOM，PowerShell 5.1 按 UTF-8 读，中文路径、空格、括号都不用转义。
 */
function relaunchHelper({ dir = '', waitPid = 0, waitMs = 90_000, startWaitMs = 15_000, installer, installerArgs = '', receipt = '', version = '', relaunch = null, powershell = '' } = {}) {
  if (!installer) throw new Error('installer required');
  if (!dir) throw new Error('dir required');
  const innerPath = path.join(dir, 'install-helper.ps1');
  const outerPath = path.join(dir, 'install-launch.ps1');
  const marker = path.join(dir, 'install-helper.started');
  const cancel = path.join(dir, 'install-helper.cancel');
  const lines = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    // 第一件事：向外层报到。报不上（写不了文件）就别往下走——外层会判失败、壳退回老路，这里再装就成了两个安装器
    `try { [System.IO.File]::WriteAllText(${psq(marker)}, [string]$PID) } catch { exit 4 }`,
    '$code = -1',
    `$waitPid = ${Math.max(0, Math.floor(Number(waitPid) || 0))}`,
    '$alive = $false',
    `if ($waitPid -gt 0) { $sh = Get-Process -Id $waitPid -ErrorAction SilentlyContinue; if ($sh) { $alive = -not $sh.WaitForExit(${Math.max(1000, Math.floor(Number(waitMs) || 0))}) } }`,
    // 壳等不到报到、已经退回老路自己起了安装器（cancel 标记）：不装、不拉
    `if ($alive) { $code = -2 } elseif (Test-Path -LiteralPath ${psq(cancel)}) { $code = -3 } else {`,
    '  Start-Sleep -Milliseconds 600',
    `  $p = Start-Process -FilePath ${psq(installer)}${installerArgs ? ' -ArgumentList ' + psq(installerArgs) : ''} -PassThru`,
    '  if ($p) { $null = $p.Handle; $p.WaitForExit(); $code = $p.ExitCode }',
    '}',
  ];
  if (receipt) {
    lines.push(`$json = '{"exit":' + [string]$code + ',"version":"${safeVersion(version)}","at":"' + (Get-Date).ToUniversalTime().ToString('o') + '"}'`);
    lines.push(`try { [System.IO.File]::WriteAllText(${psq(receipt)}, $json) } catch {}`);
  }
  if (relaunch && relaunch.exe) {
    const args = (Array.isArray(relaunch.args) ? relaunch.args : []).filter(Boolean).join(' ');
    // 壳没退出（$alive）时不拉第二个：单实例锁会让它立刻退出，反倒把 --hidden 之外的参数当成「用户双击」亮窗；
    // 老路的安装器在装（-3）时也不拉：装到一半拉起来只会占住文件
    lines.push(`if (-not $alive -and $code -ne -3 -and (Test-Path -LiteralPath ${psq(relaunch.exe)})) { Start-Process -FilePath ${psq(relaunch.exe)}${args ? ' -ArgumentList ' + psq(args) : ''} }`);
  }
  const script = lines.join('\r\n');
  const ps = powershell || 'powershell.exe';
  const psArgs = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden';
  // 外层：起内层，等它写下报到标记（最多 startWaitMs）再以 0 退出；起不来（Start-Process 抛错 → 1）或等不到（3）都告诉调用方，
  // 等不到时顺手写 cancel 标记（调用方也会写一次：外层万一被它的超时先杀了）
  const outer = [
    "$ErrorActionPreference = 'Stop'",
    `Start-Process -FilePath ${psq(ps)} -WindowStyle Hidden -ArgumentList ${psq(`${psArgs} -File "${innerPath}"`)}`,
    `$deadline = (Get-Date).AddMilliseconds(${Math.max(1000, Math.floor(Number(startWaitMs) || 0))})`,
    'while ((Get-Date) -lt $deadline) {',
    `  if (Test-Path -LiteralPath ${psq(marker)}) { exit 0 }`,
    '  Start-Sleep -Milliseconds 200',
    '}',
    `try { [System.IO.File]::WriteAllText(${psq(cancel)}, 'timeout') } catch {}`,
    'exit 3',
  ].join('\r\n');
  return {
    file: ps,
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', outerPath],
    script,
    outer,
    dir,
    innerPath,
    outerPath,
    marker,
    cancel,
  };
}

/** 把 relaunchHelper 的两段脚本落盘（UTF-8 带 BOM：PowerShell 5.1 没有 BOM 会按本机 ANSI 读坏中文路径），清掉上一次的报到 / 作废标记。 */
function writeHelperFiles(h) {
  fs.mkdirSync(h.dir, { recursive: true });
  for (const f of [h.marker, h.cancel]) fs.rmSync(f, { force: true });
  fs.writeFileSync(h.innerPath, '﻿' + h.script, 'utf8');
  fs.writeFileSync(h.outerPath, '﻿' + h.outer, 'utf8');
}

/** 回执：{ exit:number, version, at } 或 null（没有 / 坏了）。容 BOM。 */
function readReceipt(text) {
  try {
    const j = JSON.parse(String(text || '').replace(/^﻿/, ''));
    if (!j || typeof j !== 'object' || !Number.isFinite(Number(j.exit))) return null;
    return { exit: Number(j.exit), version: safeVersion(j.version), at: String(j.at || '') };
  } catch { return null; }
}

/** 装完回来后的那条系统通知。hosting：这台电脑托管着本机服务端。 */
function afterUpdateNotice({ version = '', hosting = false, name = '' } = {}) {
  return {
    title: ut('已更新到 {version}', { version }),
    body: hosting ? ut('本机服务端已经回来了，手机和网页会自己重连。') : ut('{name} 已更新到新版本。', { name }),
  };
}

/**
 * 等空闲装更新期间，服务端那边的状态（GET /api/admin/service 的 restart）说明了什么：
 *   'waiting'   还在等（服务端挂着空闲重启，或刚请求还没挂上）
 *   'going'     服务端已经在排空退出了，等它退
 *   'dropped'   服务端那边不等了（控制台点了取消 / 等满 30 分钟放弃），这次不装
 *   'gone'      连不上服务端了（已退出）——可以装
 * svc 为 null 表示这一拍没连上；misses = 连续没连上的次数（2 次以上才算真走了，别被一次超时骗）。
 */
function handoffPhase(svc, { misses = 0, requestedAt = 0, now = Date.now() } = {}) {
  if (!svc) return misses >= 2 ? 'gone' : 'waiting';
  const r = svc.restart || {};
  if (r.going) return 'going';
  if (r.pending) return 'waiting';
  // 刚发出请求、服务端还没来得及挂上（或这一拍读的是请求前的缓存）：给 8 秒宽限
  if (now - requestedAt < 8000) return 'waiting';
  return 'dropped';
}

// 装更新期间壳又被打开、回执还没写出来时，最多等多久再判「没装成」：小助手自己会写回执（连等不到壳退出也写），
// 这只是它也没了（断电、被结束）时的兜底
const RECEIPT_WAIT_MAX_MS = 10 * 60_000;

/**
 * 启动对账：上个进程留在 state.json 里的状态 → 这次开局怎么办。上个进程没了，它写的任何「进行中」都不再成立，不处理就会一直显示下去。
 *   fileExists(file)；current：装着的版本；compare(a, b)；receipt：读出来的回执（没有 / 读不出 = null）。
 * 返回 null = 照留（静止状态）；否则
 *   { action:'reset', state:'none'|'ready' }  回到这个静止状态（下到一半的 .partial 与计划文件不动，再点就从断点续）
 *   { action:'installed' } | { action:'failed' }  上次安装的结果
 *   { action:'wait' }  安装器可能还在跑，过一会儿再对一次
 */
function leftoverState(state, { fileExists = () => false, current = '', compare, receipt = null, now = Date.now() } = {}) {
  const st = state && typeof state === 'object' ? state : {};
  const has = () => Boolean(st.file) && fileExists(st.file);
  // 上次没装成、之后用户自己下安装包装上了：别还挂着「安装已中止」
  if (st.state === 'failed' && st.attempted && compare(current, st.attempted) >= 0) return { action: 'reset', state: 'none' };
  if (['none', 'error', 'failed'].includes(st.state)) return null;
  if (st.state === 'ready') return has() ? null : { action: 'reset', state: 'none' };
  if (st.state === 'waiting-idle' || st.state === 'handing-off') return { action: 'reset', state: has() ? 'ready' : 'none' };
  if (st.state === 'installing' && st.attempted) {
    if (compare(current, st.attempted) >= 0) return { action: 'installed' };
    const age = now - Number(st.launchedAt);
    if (st.receipt && !receipt && age >= 0 && age < RECEIPT_WAIT_MAX_MS) return { action: 'wait' };
    return { action: 'failed' };
  }
  return { action: 'reset', state: 'none' };
}

/**
 * 更新是不是正忙着（不能再起一次下载 / 安装，查更新也别把状态冲成 none）：'' | 'waiting'（等对话跑完）| 'working'。
 * 只认进程内的标记；state 是落盘的展示状态，仅用来区分说法——拿它当锁，进程中途退出后锁就永远没人放。
 */
function updateBusy({ downloading = false, remoteBusy = false, pendingInstall = null, installLaunching = false, settling = false, state = '' } = {}) {
  if (!(downloading || remoteBusy || pendingInstall || installLaunching || settling)) return '';
  return pendingInstall && state === 'waiting-idle' ? 'waiting' : 'working';
}

/** 同一时间只跑一个 run：在跑时再 start 拿到同一个 Promise。抛错先交 onError 收尾，再放锁、原样抛给调用方。 */
function singleFlight(run, onError = () => {}) {
  let running = null;
  return {
    get active() { return Boolean(running); },
    start() {
      if (running) return running;
      running = (async () => run())()
        .catch((error) => { onError(error); throw error; })
        .finally(() => { running = null; });
      return running;
    },
  };
}

module.exports = {
  INSTALL_CHOICE,
  IDLE_WAIT_MAX_MS,
  UPDATE_EN,
  ut,
  installPrompt,
  reconfigurePrompt,
  remoteDecision,
  installerExitText,
  relaunchHelper,
  writeHelperFiles,
  readReceipt,
  afterUpdateNotice,
  handoffPhase,
  leftoverState,
  updateBusy,
  singleFlight,
  temporaryNote,
};
