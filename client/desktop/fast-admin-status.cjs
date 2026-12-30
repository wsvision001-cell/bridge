'use strict';

// 附着形态的服务进程状态快速原生探针（替代每次拉起 powershell.exe 跑 admin.ps1 -Action status）：
//   · 输出 JSON 与 admin.ps1 的 default(status) 分支 100% 同构，直接喂给 server-process.cjs 的 parseAdminStatus；
//   · 底层走 win32-native.node（GetExtendedTcpTable + Toolhelp32/NtQueryInformationProcess + ITaskService COM），
//     单次耗时 < 1ms（原 PowerShell + 5 次 WMI Win32_Process + 2 次 schtasks.exe 每次 600~1500ms）；
//   · 若原生件不可用、或目标端口被同名 node.exe 占着但跨权限拿不到命令行（无法断定是不是 bridge），返回 null，
//     由调用方自动回落 admin.ps1，确保零误判。

const fs = require('node:fs');
const path = require('node:path');
const { loadWin32Native } = require('./win32-native.cjs');

const NODE_NAME_RE = /^node(?:\.exe)?$/i;
const BRIDGE_CMD_RE = /(?:^|[\\/\s"'])(?:src[\\/])server\.mjs(?:["'\s]|$)/i;
const TUNNEL_CMD_RE = /cloudflared-bridge\.yml/i;
const WATCHDOG_CMD_RE = /tunnel-watchdog/i;
const HK_NODE_CMD_RE = /hk-tunnel\.mjs/i;
const HK_SSH_CMD_RE = /bridge_hk_tunnel/i;
const HOME_LINE_CMD_RE = /home-line\.mjs/i;
const UNMAP_ARG_RE = /--unmap/i;

function isBridgeServerProc(proc) {
  if (!proc) return false;
  return NODE_NAME_RE.test(String(proc.name || ''))
    && BRIDGE_CMD_RE.test(String(proc.commandLine || ''));
}

function defaultStartupDir(env = process.env) {
  const appData = env.APPDATA || '';
  return appData ? path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup') : '';
}

/**
 * 原生快速查询附着工程的服务进程与自启状态。
 * 返回 `{ ok: true, out: JSON字符串 }`，不可用或需回落时返回 `null`。
 */
function queryFastAdminStatus({
  root,
  phonePort = 8787,
  native = loadWin32Native(),
  existsSync = fs.existsSync,
  startupDir = defaultStartupDir(),
} = {}) {
  if (!native || !root) return null;
  if (typeof native.getListeningPids !== 'function'
    || typeof native.listProcesses !== 'function'
    || typeof native.isTaskRegistered !== 'function') {
    return null;
  }

  const port = Number(phonePort) || 8787;
  let listenerPids;
  let procs;
  let autostartTask;
  let serverTask;
  try {
    listenerPids = native.getListeningPids(port);
    if (!Array.isArray(listenerPids)) return null;
    const ownerPid = listenerPids.length ? Number(listenerPids[0]) : 0;
    procs = native.listProcesses(
      ['node.exe', 'cloudflared.exe', 'ssh.exe'],
      ownerPid > 0 ? [ownerPid] : [],
    );
    autostartTask = Boolean(native.isTaskRegistered('BridgeAutostart'));
    serverTask = Boolean(native.isTaskRegistered('BridgeServer'));
  } catch {
    return null;
  }

  const list = Array.isArray(procs) ? procs : [];
  const ownerPid = Array.isArray(listenerPids) && listenerPids.length ? Number(listenerPids[0]) : 0;

  // 1. ServerInfo
  let server;
  if (!ownerPid) {
    server = { running: false };
  } else {
    const raw = list.find((p) => Number(p.pid) === ownerPid);
    if (!raw) {
      // 刚在两步快照间隙退出：回落或重查，这里保守交给回落确认
      return null;
    }
    if (NODE_NAME_RE.test(String(raw.name || '')) && !raw.commandLine) {
      // 跨提升权限的 node.exe 读不到命令行时，不能武断标 occupied，交给回落路径判
      return null;
    }
    if (!isBridgeServerProc(raw)) {
      server = {
        running: false,
        occupied: true,
        pid: ownerPid,
        processName: String(raw.name || ''),
      };
    } else {
      server = {
        running: true,
        pid: ownerPid,
        uptimeSec: Math.max(0, Math.trunc(Number(raw.uptimeSec) || 0)),
      };
    }
  }

  // 2. TunnelInfo
  const cf = list.find((p) => /^cloudflared(?:\.exe)?$/i.test(String(p.name || '')) && TUNNEL_CMD_RE.test(String(p.commandLine || '')));
  const tunnel = cf
    ? { running: true, pid: Number(cf.pid), uptimeSec: Math.max(0, Math.trunc(Number(cf.uptimeSec) || 0)) }
    : { running: false };

  // 3. WatchdogInfo
  const wd = list.find((p) => NODE_NAME_RE.test(String(p.name || '')) && WATCHDOG_CMD_RE.test(String(p.commandLine || '')));
  const watchdog = wd
    ? { running: true, pid: Number(wd.pid), uptimeSec: Math.max(0, Math.trunc(Number(wd.uptimeSec) || 0)) }
    : { running: false };

  // 4. HkTunnelInfo
  let hkTunnel;
  if (!existsSync(path.join(root, 'task-hk-tunnel.vbs'))) {
    hkTunnel = { installed: false, running: false };
  } else {
    const k = list.find((p) => NODE_NAME_RE.test(String(p.name || '')) && HK_NODE_CMD_RE.test(String(p.commandLine || '')));
    const s = list.find((p) => /^ssh(?:\.exe)?$/i.test(String(p.name || '')) && HK_SSH_CMD_RE.test(String(p.commandLine || '')));
    hkTunnel = {
      installed: true,
      running: Boolean(k),
      ssh: Boolean(s),
      ...(k ? { pid: Number(k.pid), uptimeSec: Math.max(0, Math.trunc(Number(k.uptimeSec) || 0)) } : {}),
      ...(s ? { sshPid: Number(s.pid) } : {}),
    };
  }

  // 5. HomeLineInfo
  let homeLine;
  if (!existsSync(path.join(root, 'task-home-line.vbs'))) {
    homeLine = { installed: false, running: false };
  } else {
    const k = list.find((p) => NODE_NAME_RE.test(String(p.name || ''))
      && HOME_LINE_CMD_RE.test(String(p.commandLine || ''))
      && !UNMAP_ARG_RE.test(String(p.commandLine || '')));
    homeLine = {
      installed: true,
      running: Boolean(k),
      ...(k ? { pid: Number(k.pid), uptimeSec: Math.max(0, Math.trunc(Number(k.uptimeSec) || 0)) } : {}),
    };
  }

  // 6. Autostart
  const hasStartupFile = (name) => Boolean(startupDir && existsSync(path.join(startupDir, name)));
  const autostart = {
    server: Boolean(autostartTask || hasStartupFile('ClaudeBridge-Server.vbs')),
    tunnel: Boolean(autostartTask || hasStartupFile('ClaudeBridge-Tunnel.vbs')),
    watchdog: Boolean(autostartTask || hasStartupFile('ClaudeBridge-Watchdog.vbs')),
  };

  const payload = {
    server,
    tunnel,
    watchdog,
    hkTunnel,
    homeLine,
    autostart,
    autostartTask,
    serverTask,
    phonePort: port,
  };

  return { ok: true, out: JSON.stringify(payload), error: '' };
}

module.exports = {
  isBridgeServerProc,
  queryFastAdminStatus,
};
