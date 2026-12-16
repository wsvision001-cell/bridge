'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  adminAction, parseAdminStatus, capabilitiesFor, mergeStatus,
  formatUptime, dangerPrompt, actionLabel,
} = require('./server-process.cjs');

test('动作名映射只认白名单里的组合', () => {
  assert.equal(adminAction('server', 'restart'), 'restart-server');
  assert.equal(adminAction('tunnel', 'stop'), 'stop-tunnel');
  assert.equal(adminAction('both', 'restart'), 'restart-both');
  assert.equal(adminAction('autostart', 'install'), 'install');
  // 越权/拼错一律回空串——main.cjs 据此拒绝，绝不把任意串拼进 -Action。
  assert.equal(adminAction('server', 'delete'), '');
  assert.equal(adminAction('both', 'stop'), '');
  assert.equal(adminAction('', ''), '');
  assert.equal(adminAction('__proto__', 'restart'), '');
});

test('status 解析：正常输出规范化成固定形状', () => {
  const raw = JSON.stringify({
    server: { running: true, pid: 4212, uptimeSec: 90061.7 },
    tunnel: { running: false },
    watchdog: { running: true, pid: 9001, uptimeSec: 30 },
    autostart: { server: true, tunnel: true, watchdog: false },
    phonePort: 8787,
  });
  const st = parseAdminStatus(raw);
  assert.equal(st.ok, true);
  assert.deepEqual(st.server, { running: true, pid: 4212, uptimeSec: 90062 });
  assert.deepEqual(st.tunnel, { running: false, pid: 0, uptimeSec: 0 });
  assert.deepEqual(st.autostart, { server: true, tunnel: true, watchdog: false });
  assert.equal(st.phonePort, 8787);
});

test('status 解析：BOM / 空输出 / 非 JSON / ok:false 各自留下可读原因', () => {
  assert.equal(parseAdminStatus('﻿{"server":{"running":true}}').ok, true);
  assert.equal(parseAdminStatus('').ok, false);
  assert.equal(parseAdminStatus(null).ok, false);
  const bad = parseAdminStatus('Get-NetTCPConnection : 拒绝访问');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /不是 JSON/);
  const failed = parseAdminStatus('{"ok":false,"error":"Port 8787 is owned by a non-bridge process"}');
  assert.equal(failed.ok, false);
  assert.match(failed.error, /non-bridge/);
});

test('端口被别的程序占着要原样转述，不能显示成「已停止」', () => {
  const st = parseAdminStatus('{"server":{"running":false,"occupied":true,"pid":777,"processName":"python.exe"}}');
  assert.equal(st.server.occupied, true);
  assert.equal(st.server.processName, 'python.exe');
  assert.equal(st.server.running, false);
});

test('能力集按形态分档：脚本在位全功能，壳自带只有主服务，附着无脚本只剩拉起', () => {
  assert.deepEqual(capabilitiesFor('attach', true).autostart, ['install', 'remove']);
  assert.deepEqual(capabilitiesFor('own', false).server, ['start', 'stop', 'restart']);
  assert.deepEqual(capabilitiesFor('own', false).tunnel, []);
  assert.deepEqual(capabilitiesFor('attach', false).server, ['start']);
});

test('合并状态：进程在但 HTTP 不通＝unresponsive，不是 up 也不是 down', () => {
  const admin = parseAdminStatus('{"server":{"running":true,"pid":1},"tunnel":{"running":true},"watchdog":{"running":false},"autostart":{"server":true},"phonePort":8787}');
  const up = mergeStatus({ mode: 'attach', scriptAvailable: true, reachable: true, admin, port: 8787 });
  assert.equal(up.health, 'up');
  const stuck = mergeStatus({ mode: 'attach', scriptAvailable: true, reachable: false, admin, port: 8787 });
  assert.equal(stuck.health, 'unresponsive');
  assert.equal(stuck.tunnel.running, true);
});

test('合并状态：没有 admin.ps1 时以 HTTP 探活为准，隧道/自启为 null（UI 不渲染）', () => {
  const down = mergeStatus({ mode: 'own', scriptAvailable: false, reachable: false, port: 8787 });
  assert.equal(down.health, 'down');
  assert.equal(down.server.running, false);
  assert.equal(down.tunnel, null);
  assert.equal(down.autostart, null);
  const up = mergeStatus({ mode: 'own', scriptAvailable: false, reachable: true });
  assert.equal(up.health, 'up');
  assert.equal(up.server.running, true);
});

test('合并状态：admin.ps1 执行失败时保留原因，且不谎报进程在跑', () => {
  const admin = parseAdminStatus('{"ok":false,"error":"Missing launcher"}');
  const st = mergeStatus({ mode: 'attach', scriptAvailable: true, reachable: false, admin });
  assert.match(st.adminError, /Missing launcher/);
  assert.equal(st.server.running, false);
});

test('运行时长写成人话', () => {
  assert.equal(formatUptime(0), '');
  assert.equal(formatUptime(-5), '');
  assert.equal(formatUptime(45), '45 秒');
  assert.equal(formatUptime(600), '10 分钟');
  assert.equal(formatUptime(3600), '1 小时');
  assert.equal(formatUptime(3700), '1 小时 1 分钟');
  assert.equal(formatUptime(90061), '1 天 1 小时');
});

test('有后果的动作才问一次，启动类不问', () => {
  assert.equal(dangerPrompt('server', 'start'), null);
  assert.match(dangerPrompt('server', 'stop').title, /停止 Bridge 服务/);
  assert.match(dangerPrompt('autostart', 'remove').title, /开机自启/);
  assert.equal(actionLabel('server', 'restart'), '正在重启 Bridge 服务…');
});

test('缓存里的 status 拿出来用时运行时长跟着走：在跑的补上经过的秒数，没在跑的、失败的原样', () => {
  const { ageAdminStatus } = require('./server-process.cjs');
  const st = parseAdminStatus(JSON.stringify({
    server: { running: true, pid: 4212, uptimeSec: 3 },
    tunnel: { running: false },
    watchdog: { running: true, pid: 9001, uptimeSec: 0 },
    phonePort: 8787,
  }));
  const aged = ageAdminStatus(st, 12.4);
  assert.deepEqual(aged.server, { running: true, pid: 4212, uptimeSec: 15 });
  assert.deepEqual(aged.tunnel, { running: false, pid: 0, uptimeSec: 0 });
  // 运行时长本来就没给（0）：不凭空编一个出来
  assert.deepEqual(aged.watchdog, { running: true, pid: 9001, uptimeSec: 0 });
  assert.equal(aged.phonePort, 8787);
  assert.equal(st.server.uptimeSec, 3, '不改入参');
  assert.equal(ageAdminStatus(st, 0), st);
  assert.equal(ageAdminStatus(st, -5), st);
  const failed = parseAdminStatus('');
  assert.equal(ageAdminStatus(failed, 10), failed);
  assert.equal(ageAdminStatus(null, 10), null);
});

test('退出确认（S1-3）：默认按钮是「隐藏到托盘」，停服务端要明着点；有人在用才写在用的', () => {
  const { quitPrompt, QUIT_CHOICE } = require('./server-process.cjs');
  const idle = quitPrompt({ name: 'bridge 服务端' });
  assert.deepEqual(idle.buttons, ['隐藏到托盘', '退出并停止服务端', '取消']);
  assert.equal(idle.buttons[QUIT_CHOICE.HIDE], '隐藏到托盘');
  assert.equal(idle.buttons[QUIT_CHOICE.QUIT], '退出并停止服务端');
  assert.equal(idle.defaultId, QUIT_CHOICE.HIDE, '回车 = 隐藏到托盘，服务端照常在线');
  assert.equal(idle.cancelId, QUIT_CHOICE.CANCEL);
  assert.equal(idle.type, 'question');
  assert.equal(idle.title, '退出 bridge 服务端？');
  assert.doesNotMatch(idle.detail, /仍在使用中/);

  const busy = quitPrompt({ name: 'x', usage: { runs: 2, asks: 0, devices: 1 } });
  assert.equal(busy.type, 'warning');
  assert.match(busy.detail, /^服务端仍在使用中：2 个任务正在运行、1 台其他设备已连接。/);
  assert.match(busy.detail, /「隐藏到托盘」：服务端继续运行/);
  // 读不到用量（null）只说后果，不报错
  assert.equal(quitPrompt({ usage: null }).type, 'question');

  const i18n = require('./i18n.cjs');
  i18n.setLang('en');
  try {
    const en = quitPrompt({ name: 'Bridge server', usage: { runs: 1, asks: 1, devices: 0 } });
    assert.deepEqual(en.buttons, ['Hide to tray', 'Quit and stop server', 'Cancel']);
    assert.ok(![en.title, en.message, en.detail, en.checkboxLabel].some((s) => /[一-鿿]/.test(s)), JSON.stringify(en));
  } finally { i18n.setLang('zh'); }
});
