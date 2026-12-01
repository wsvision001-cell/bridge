'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mod = require('./mac-secure-origin.cjs');

function makeMockApp() {
  const calls = [];
  return {
    calls,
    app: {
      commandLine: {
        appendSwitch(name, value) {
          calls.push([name, value]);
        },
      },
    },
  };
}

function makeTempClientHome(clientJsonContent) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-mac-secure-origin-'));
  if (clientJsonContent !== undefined) {
    const cfgDir = path.join(dir, 'config');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'client.json'), clientJsonContent, 'utf8');
  }
  return dir;
}

test('normalizeInsecureOrigin：规范化合法 http: origin 并保留端口', () => {
  assert.equal(mod.normalizeInsecureOrigin('http://192.0.2.10:8787'), 'http://192.0.2.10:8787');
  assert.equal(mod.normalizeInsecureOrigin('http://192.0.2.10:8787/'), 'http://192.0.2.10:8787');
  assert.equal(mod.normalizeInsecureOrigin('HTTP://NAS1.LOCAL:8787'), 'http://nas1.local:8787');
  assert.equal(mod.normalizeInsecureOrigin('http://192.0.2.10:80'), 'http://192.0.2.10');
  assert.equal(mod.normalizeInsecureOrigin('http://[::1]:8787'), 'http://[::1]:8787');
});

test('normalizeInsecureOrigin：跳过 https、空值与非 http 协议', () => {
  for (const bad of [
    '',
    null,
    undefined,
    123,
    'https://bridge.example.invalid',
    'https://192.0.2.10:8787',
    'ws://192.0.2.10:8787',
    'file:///tmp/index.html',
    'ftp://192.0.2.10:21',
    'not-a-url',
    'http://:8787',
  ]) {
    assert.equal(mod.normalizeInsecureOrigin(bad), '', `expected empty for ${String(bad)}`);
  }
});

test('normalizeInsecureOrigin：拒绝通配符、逗号、空白、路径、查询串、片段与凭据', () => {
  for (const bad of [
    '*',
    'http://*.example.invalid:8787',
    'http://192.0.2.*:8787',
    'http://192.0.2.10:8787,http://192.0.2.11:8787',
    ' http://192.0.2.10:8787',
    'http://192.0.2.10:8787 ',
    'http://192.0.2.10:8787\t',
    'http://192.0.2.10:8787\n',
    'http://192.0.2.10:8787 extra',
    'http://192.0.2.10:8787/api',
    'http://192.0.2.10:8787/a/b',
    'http://192.0.2.10:8787//',
    'http://192.0.2.10:8787/..',
    'http://192.0.2.10:8787\\api',
    'http://192.0.2.10:8787?foo=1',
    'http://192.0.2.10:8787?',
    'http://192.0.2.10:8787#frag',
    'http://192.0.2.10:8787#',
    'http://admin:secret@192.0.2.10:8787',
    'http://@192.0.2.10:8787',
  ]) {
    assert.equal(mod.normalizeInsecureOrigin(bad), '', `expected rejected for ${JSON.stringify(bad)}`);
  }
});

test('collectInsecureOrigins：同步读取 client.json 主地址与候选地址，去重并过滤非法项', () => {
  const home = makeTempClientHome('\uFEFF' + JSON.stringify({
    server: {
      kind: 'remote',
      origin: 'http://192.0.2.10:8787',
      address: {
        candidates: [
          'https://bridge.example.invalid',
          'http://192.0.2.10:8787/',
          'http://nas1.local:8787',
          'http://192.0.2.11:8787/bad-path',
          'http://*.example.invalid:8787',
          'http://192.0.2.12:9000',
        ],
      },
    },
  }));
  try {
    const origins = mod.collectInsecureOrigins({
      clientHome: home,
      env: { BRIDGE_SERVER_ORIGIN: 'http://192.0.2.10:8787' },
    });
    assert.deepEqual(origins, [
      'http://192.0.2.10:8787',
      'http://nas1.local:8787',
      'http://192.0.2.12:9000',
    ]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('collectInsecureOrigins：文件缺失、损坏或非 remote 配置时安全返回空数组', () => {
  const emptyHome = makeTempClientHome(undefined);
  const brokenHome = makeTempClientHome('{broken json');
  const managedHome = makeTempClientHome(JSON.stringify({ server: { kind: 'managed', origin: 'http://192.0.2.10:8787' } }));
  try {
    assert.deepEqual(mod.collectInsecureOrigins({ clientHome: emptyHome, env: {} }), []);
    assert.deepEqual(mod.collectInsecureOrigins({ clientHome: brokenHome, env: {} }), []);
    assert.deepEqual(mod.collectInsecureOrigins({ clientHome: managedHome, env: {} }), []);
  } finally {
    fs.rmSync(emptyHome, { recursive: true, force: true });
    fs.rmSync(brokenHome, { recursive: true, force: true });
    fs.rmSync(managedHome, { recursive: true, force: true });
  }
});

test('applySecureOrigins：非 macOS（win32 / linux）一律不动作', () => {
  for (const platform of ['win32', 'linux']) {
    const { app, calls } = makeMockApp();
    const logs = [];
    const state = mod.applySecureOrigins({
      app,
      platform,
      config: { server: { kind: 'remote', origin: 'http://192.0.2.10:8787' } },
      env: {},
      log: (line) => logs.push(line),
    });
    assert.equal(state.applied, false);
    assert.deepEqual(state.origins, []);
    assert.deepEqual(calls, []);
    assert.equal(state.needsRestartFor('http://192.0.2.20:8787'), false);
    assert.deepEqual(state.noteOriginChanged('http://192.0.2.20:8787'), { needsRestart: false, origin: '' });
    assert.deepEqual(logs, []);
  }
});

test('applySecureOrigins：macOS 下 https 或空配置不追加开关', () => {
  for (const config of [
    {},
    { server: { kind: 'remote', origin: '' } },
    { server: { kind: 'remote', origin: 'https://bridge.example.invalid', address: { candidates: ['https://alt.example.invalid'] } } },
  ]) {
    const { app, calls } = makeMockApp();
    const state = mod.applySecureOrigins({ app, platform: 'darwin', config, env: {} });
    assert.equal(state.applied, false);
    assert.deepEqual(state.origins, []);
    assert.deepEqual(calls, []);
  }
});

test('applySecureOrigins：macOS 多个 http 地址用逗号拼接且只调用一次 appendSwitch', () => {
  const { app, calls } = makeMockApp();
  const logs = [];
  const state = mod.applySecureOrigins({
    app,
    platform: 'darwin',
    env: { BRIDGE_SERVER_ORIGIN: 'http://192.0.2.10:8787' },
    config: {
      server: {
        kind: 'remote',
        origin: 'https://bridge.example.invalid',
        address: {
          candidates: [
            'http://nas1.local:8787',
            'http://192.0.2.10:8787',
            'http://192.0.2.20:8788',
            'https://public.example.invalid',
          ],
        },
      },
    },
    log: (line) => logs.push(line),
  });
  assert.equal(state.applied, true);
  assert.deepEqual(state.origins, [
    'http://192.0.2.10:8787',
    'http://nas1.local:8787',
    'http://192.0.2.20:8788',
  ]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [
    'unsafely-treat-insecure-origin-as-secure',
    'http://192.0.2.10:8787,http://nas1.local:8787,http://192.0.2.20:8788',
  ]);
  assert.equal(logs.length, 1);
});

test('applySecureOrigins：运行中切到新 http 地址记日志提示需重启，已启用地址或 https 不提示', () => {
  const { app } = makeMockApp();
  const logs = [];
  const state = mod.applySecureOrigins({
    app,
    platform: 'darwin',
    env: {},
    config: {
      server: {
        kind: 'remote',
        origin: 'http://192.0.2.10:8787',
        address: { candidates: ['http://nas1.local:8787'] },
      },
    },
    log: (line) => logs.push(line),
  });
  logs.length = 0;

  assert.equal(state.needsRestartFor('http://192.0.2.10:8787'), false);
  assert.equal(state.needsRestartFor('http://nas1.local:8787/'), false);
  assert.equal(state.needsRestartFor('https://bridge.example.invalid'), false);
  assert.deepEqual(state.noteOriginChanged('http://nas1.local:8787'), { needsRestart: false, origin: 'http://nas1.local:8787' });
  assert.deepEqual(state.noteOriginChanged('https://bridge.example.invalid'), { needsRestart: false, origin: '' });
  assert.deepEqual(logs, []);

  assert.equal(state.needsRestartFor('http://192.0.2.99:8787'), true);
  assert.deepEqual(state.noteOriginChanged('http://192.0.2.99:8787'), { needsRestart: true, origin: 'http://192.0.2.99:8787' });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /192\.0\.2\.99:8787/);
  assert.match(logs[0], /重启/);
});
