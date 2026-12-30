'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { queryFastAdminStatus, isBridgeServerProc } = require('./fast-admin-status.cjs');
const { parseAdminStatus } = require('./server-process.cjs');

test('isBridgeServerProc 与 admin.ps1 的命令行匹配规则完全一致', () => {
  assert.equal(isBridgeServerProc({ name: 'node.exe', commandLine: '"C:\\Program Files\\nodejs\\node.exe" src\\server.mjs' }), true);
  assert.equal(isBridgeServerProc({ name: 'node', commandLine: 'node "C:/Users/you/claude-bridge/src/server.mjs" --flag' }), true);
  assert.equal(isBridgeServerProc({ name: 'node.exe', commandLine: 'node scripts/other-server.mjs' }), false);
  assert.equal(isBridgeServerProc({ name: 'python.exe', commandLine: 'python src/server.mjs' }), false);
});

test('queryFastAdminStatus 产出与 admin.ps1 完全同构且通过 parseAdminStatus 校验的 JSON', () => {
  const fakeNative = {
    getListeningPids: (port) => (port === 8787 ? [4212] : []),
    listProcesses: () => [
      { pid: 4212, name: 'node.exe', uptimeSec: 3650, commandLine: '"C:\\Program Files\\nodejs\\node.exe" "C:\\bridge\\src\\server.mjs"' },
      { pid: 5100, name: 'cloudflared.exe', uptimeSec: 7200, commandLine: 'cloudflared.exe tunnel --config C:\\bridge\\cloudflared-bridge.yml run' },
      { pid: 5200, name: 'node.exe', uptimeSec: 7190, commandLine: 'node.exe C:\\bridge\\scripts\\tunnel-watchdog.mjs' },
      { pid: 6100, name: 'node.exe', uptimeSec: 1800, commandLine: 'node.exe C:\\bridge\\hk-tunnel.mjs' },
      { pid: 6105, name: 'ssh.exe', uptimeSec: 1795, commandLine: 'ssh.exe -i C:\\keys\\bridge_hk_tunnel -R 8787:127.0.0.1:8787 hk' },
      { pid: 7100, name: 'node.exe', uptimeSec: 900, commandLine: 'node.exe C:\\bridge\\home-line.mjs' },
    ],
    isTaskRegistered: (name) => name === 'BridgeServer' || name === 'BridgeAutostart',
  };
  const existingFiles = new Set([
    'C:\\bridge\\task-hk-tunnel.vbs',
    'C:\\bridge\\task-home-line.vbs',
  ]);
  const raw = queryFastAdminStatus({
    root: 'C:\\bridge',
    phonePort: 8787,
    native: fakeNative,
    existsSync: (p) => existingFiles.has(p),
    startupDir: 'C:\\Startup',
  });
  assert.ok(raw && raw.ok);
  const parsed = parseAdminStatus(raw.out);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.server, { running: true, pid: 4212, uptimeSec: 3650 });
  assert.deepEqual(parsed.tunnel, { running: true, pid: 5100, uptimeSec: 7200 });
  assert.deepEqual(parsed.watchdog, { running: true, pid: 5200, uptimeSec: 7190 });
  assert.deepEqual(parsed.autostart, { server: true, tunnel: true, watchdog: true });
  assert.equal(parsed.phonePort, 8787);

  const obj = JSON.parse(raw.out);
  assert.deepEqual(obj.hkTunnel, { installed: true, running: true, ssh: true, pid: 6100, uptimeSec: 1800, sshPid: 6105 });
  assert.deepEqual(obj.homeLine, { installed: true, running: true, pid: 7100, uptimeSec: 900 });
  assert.equal(obj.autostartTask, true);
  assert.equal(obj.serverTask, true);
});

test('端口被非 bridge 进程占用时，queryFastAdminStatus 准确标记 occupied', () => {
  const raw = queryFastAdminStatus({
    root: 'C:\\bridge',
    phonePort: 8787,
    native: {
      getListeningPids: () => [999],
      listProcesses: () => [{ pid: 999, name: 'python.exe', uptimeSec: 12, commandLine: 'python -m http.server 8787' }],
      isTaskRegistered: () => false,
    },
    existsSync: () => false,
    startupDir: 'C:\\Startup',
  });
  assert.ok(raw && raw.ok);
  const parsed = parseAdminStatus(raw.out);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.server.running, false);
  assert.equal(parsed.server.occupied, true);
  assert.equal(parsed.server.pid, 999);
  assert.equal(parsed.server.processName, 'python.exe');
});

test('跨权限 node.exe 无法读取命令行时返回 null 交由 PowerShell 回落判定，绝不误报 occupied', () => {
  const raw = queryFastAdminStatus({
    root: 'C:\\bridge',
    phonePort: 8787,
    native: {
      getListeningPids: () => [888],
      listProcesses: () => [{ pid: 888, name: 'node.exe', uptimeSec: 100, commandLine: '' }],
      isTaskRegistered: () => false,
    },
    existsSync: () => false,
  });
  assert.equal(raw, null);
});
