'use strict';

// 连哪台服务端：地址规范化、老 role.json 的换算、设备令牌按 origin 存取。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const link = require('./server-link.cjs');

const tmpHome = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-link-'));
  fs.mkdirSync(path.join(home, 'config'), { recursive: true });
  fs.mkdirSync(path.join(home, 'data'), { recursive: true });
  return home;
};
const writeJson = (file, obj) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj)); };

test('地址：只留 origin；公网必须 https，本机 / 局域网可以 http', () => {
  assert.equal(link.normalizeOrigin('https://bridge.example.com/app?x=1'), 'https://bridge.example.com');
  assert.equal(link.normalizeOrigin(' http://127.0.0.1:8787/ '), 'http://127.0.0.1:8787');
  assert.equal(link.normalizeOrigin('http://192.168.1.20:8787'), 'http://192.168.1.20:8787');
  assert.equal(link.normalizeOrigin('http://100.88.1.2'), 'http://100.88.1.2');   // Tailscale 等 CGNAT 段
  assert.equal(link.normalizeOrigin('http://bridge.example.com'), '');
  assert.equal(link.normalizeOrigin('https://user:pw@bridge.example.com'), '');
  assert.equal(link.normalizeOrigin('ftp://x'), '');
  assert.equal(link.normalizeOrigin('not a url'), '');
});

test('没配过：kind 为空；client.json 的 server 优先于老 role.json', () => {
  const home = tmpHome();
  assert.equal(link.resolve({ clientHome: home, installRoot: home }).kind, '');
  writeJson(path.join(home, 'config', 'role.json'), { role: 'server' });
  writeJson(path.join(home, 'data', 'config.json'), { port: 8800, token: 't' });
  const m = link.resolve({ clientHome: home, installRoot: home, env: {} });
  assert.equal(m.kind, 'managed');
  assert.equal(m.origin, 'http://127.0.0.1:8800');
  assert.equal(m.local, true);
  assert.equal(m.migratedFrom, 'role.server');
  writeJson(path.join(home, 'config', 'client.json'), { server: { kind: 'remote', origin: 'https://b.example.com/' } });
  const r = link.resolve({ clientHome: home, installRoot: home, env: {} });
  assert.deepEqual([r.kind, r.origin, r.local], ['remote', 'https://b.example.com', false]);
});

test('老「附着形态」换算成 attach：端口与配置读那份工程', () => {
  const home = tmpHome();
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-proj-'));
  writeJson(path.join(proj, 'config.json'), { port: 8787, token: 'admin', vaultPath: 'C:/v' });
  writeJson(path.join(home, 'config', 'role.json'), { role: 'server', attachRoot: proj });
  const a = link.resolve({ clientHome: home, installRoot: home, env: {} });
  assert.equal(a.kind, 'attach');
  assert.equal(a.root, path.resolve(proj));
  assert.equal(a.configPath, path.join(path.resolve(proj), 'config.json'));
  assert.equal(a.origin, 'http://127.0.0.1:8787');
  assert.equal(a.programRoot, path.resolve(proj));
});

test('设备令牌按 origin 各存一份，加解密由调用方注入', () => {
  const home = tmpHome();
  const enc = (s) => Buffer.from('E:' + s, 'utf8');
  const dec = (b) => b.toString('utf8').replace(/^E:/, '');
  link.writeDevice(home, 'https://a.example.com', { deviceId: 'd-1', owner: 'admin', name: 'PC', token: 'secret-a' }, enc);
  link.writeDevice(home, 'http://127.0.0.1:8787', { deviceId: 'd-2', owner: 'u:bob', name: 'PC', token: 'secret-b' }, enc);
  const raw = fs.readFileSync(path.join(home, 'config', 'device.json'), 'utf8');
  assert.ok(!raw.includes('secret-a'), '落盘的是加密后的');
  assert.deepEqual(link.readDevice(home, 'https://a.example.com', dec), { deviceId: 'd-1', owner: 'admin', name: 'PC', token: 'secret-a' });
  assert.equal(link.readDevice(home, 'http://127.0.0.1:8787', dec).owner, 'u:bob');
  assert.equal(link.readDevice(home, 'https://other.example.com', dec), null);
  assert.equal(link.forgetDevice(home, 'https://a.example.com'), true);
  assert.equal(link.readDevice(home, 'https://a.example.com', dec), null);
});

test('readDeviceId 只读设备 id、不碰解密（同步 connection:sync 用）；没有记录回空串', () => {
  const home = tmpHome();
  // 加密函数产出的是解不开的密文：readDeviceId 照样拿到 id（它根本不解密）
  const enc = () => Buffer.from('opaque-ciphertext', 'utf8');
  link.writeDevice(home, 'https://a.example.com', { deviceId: 'd-1', owner: 'admin', name: 'PC', token: 'secret-a' }, enc);
  assert.equal(link.readDeviceId(home, 'https://a.example.com'), 'd-1');
  assert.equal(link.readDeviceId(home, 'https://other.example.com'), '');
  // 记录不全（没令牌）与 readDevice 同样当作没有
  fs.writeFileSync(path.join(home, 'config', 'device.json'), JSON.stringify({ 'https://b.example.com': { deviceId: 'd-2', token: '' } }));
  assert.equal(link.readDeviceId(home, 'https://b.example.com'), '');
  assert.equal(link.readDeviceId(tmpHome(), 'https://a.example.com'), '');
});

test('只有瘦客户端的平台（macOS）：本机服务端形态一律不成立，只认 remote', () => {
  const home = tmpHome();
  const cfg = path.join(home, 'config', 'client.json');
  for (const server of [{ kind: 'managed' }, { kind: 'attach', root: home }]) {
    writeJson(cfg, { server });
    assert.equal(link.resolve({ clientHome: home, installRoot: home, env: {}, platform: 'darwin' }).kind, '');
    assert.notEqual(link.resolve({ clientHome: home, installRoot: home, env: {}, platform: 'win32' }).kind, '');
  }
  fs.rmSync(cfg);
  writeJson(path.join(home, 'config', 'role.json'), { role: 'server' });
  assert.equal(link.resolve({ clientHome: home, installRoot: home, env: {}, platform: 'darwin' }).kind, '');
  writeJson(cfg, { server: { kind: 'remote', origin: 'http://192.168.1.20:8787' } });
  const spec = link.resolve({ clientHome: home, installRoot: home, env: {}, platform: 'darwin' });
  assert.deepEqual([spec.kind, spec.origin, spec.local], ['remote', 'http://192.168.1.20:8787', false]);
});

test('hasServerComponent：瘦客户端平台恒为 false，哪怕文件都在', () => {
  const root = tmpHome();
  writeJson(path.join(root, 'app', 'src', 'server.mjs'), {});
  writeJson(path.join(root, 'runtime', 'node.exe'), {});
  assert.equal(link.hasServerComponent(root, 'win32'), true);
  assert.equal(link.hasServerComponent(root, 'darwin'), false);
});

test('hasServerComponent 同时识别独立便携 runtime/node.exe 与共享运行时 app/package.json', () => {
  const dir = tmpHome();
  assert.equal(link.hasServerComponent(dir, 'win32'), false);
  writeJson(path.join(dir, 'app', 'src', 'server.mjs'), {});
  assert.equal(link.hasServerComponent(dir, 'win32'), false);
  writeJson(path.join(dir, 'app', 'package.json'), { name: 'claude-bridge' });
  assert.equal(link.hasServerComponent(dir, 'win32'), true);
});
