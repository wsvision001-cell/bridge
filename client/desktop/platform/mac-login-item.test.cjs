'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const login = require('./mac-login-item.cjs');
const i18n = require('../i18n.cjs');

function fakeApp({ packaged = true, settings = { openAtLogin: false } } = {}) {
  return {
    isPackaged: packaged, settings: { ...settings }, sets: [],
    getLoginItemSettings() { return { ...this.settings }; },
    setLoginItemSettings(o) { this.sets.push(o); this.settings = { ...this.settings, openAtLogin: o.openAtLogin }; },
  };
}

test('非 macOS：不做事（createAutostart 回 null、openedAtLogin 回 false、不碰 app）', () => {
  const calls = [];
  const spy = new Proxy({}, { get: (_t, k) => () => { calls.push(k); return {}; } });
  assert.equal(login.createAutostart({ app: spy, platform: 'win32' }), null);
  assert.equal(login.createAutostart({ app: spy, platform: 'linux' }), null);
  assert.equal(login.openedAtLogin({ app: spy, platform: 'win32' }), false);
  assert.deepEqual(calls, []);
});

test('开关：state 与 Windows 同一形状 { supported, enabled }，set 走系统登录项且不传已弃用的 openAsHidden', () => {
  const app = fakeApp();
  const a = login.createAutostart({ app, platform: 'darwin' });
  assert.deepEqual(a.state(), { supported: true, enabled: false });
  a.set(true);
  assert.deepEqual(app.sets, [{ openAtLogin: true }]);
  assert.deepEqual(a.state(), { supported: true, enabled: true });
  a.set(false);
  assert.deepEqual(a.state(), { supported: true, enabled: false });
  assert.equal(a.turnedOffInApp(), false);
});

test('开发形态（electron 本体）不支持', () => {
  const a = login.createAutostart({ app: fakeApp({ packaged: false }), platform: 'darwin' });
  assert.deepEqual(a.state(), { supported: false, enabled: false });
});

test('读登录项失败：当不支持，不抛', () => {
  const app = fakeApp();
  app.getLoginItemSettings = () => { throw new Error('boom'); };
  assert.deepEqual(login.createAutostart({ app, platform: 'darwin' }).state(), { supported: false, enabled: false });
});

test('待批准（自签应用常见）：不报成已开，并带用户去系统设置', async () => {
  const app = fakeApp({ settings: { openAtLogin: true, status: 'requires-approval' } });
  const opened = [];
  const dialog = { showMessageBox: async () => ({ response: 0 }) };
  const shell = { openExternal: async (u) => { opened.push(u); } };
  const a = login.createAutostart({ app, dialog, shell, platform: 'darwin' });
  assert.deepEqual(a.state(), { supported: true, enabled: false, needsApproval: true });
  a.set(true);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(opened, [login.LOGIN_ITEMS_PANE]);
});

test('引导：选「稍后」不跳转；弹窗失败不抛', async () => {
  const opened = [];
  const shell = { openExternal: async (u) => { opened.push(u); } };
  assert.equal(await login.guideApproval({ dialog: { showMessageBox: async () => ({ response: 1 }) }, shell }), true);
  assert.deepEqual(opened, []);
  assert.equal(await login.guideApproval({ dialog: { showMessageBox: async () => { throw new Error('x'); } }, shell }), false);
  assert.equal(await login.guideApproval({ dialog: null, shell }), false);
});

test('被登录拉起 → 静默（对应 Windows 的 --hidden）；读不出一律当没有', () => {
  const at = (s) => ({ getLoginItemSettings: () => s });
  assert.equal(login.openedAtLogin({ app: at({ wasOpenedAtLogin: true }), platform: 'darwin' }), true);
  assert.equal(login.openedAtLogin({ app: at({ wasOpenedAtLogin: false }), platform: 'darwin' }), false);
  assert.equal(login.openedAtLogin({ app: { getLoginItemSettings() { throw new Error('x'); } }, platform: 'darwin' }), false);
  assert.equal(login.openedAtLogin({ platform: 'darwin' }), false);
});

test('引导文案英文下不漏中文', async () => {
  i18n.setLang('en');
  try {
    let seen = null;
    await login.guideApproval({ dialog: { showMessageBox: async (o) => { seen = o; return { response: 1 }; } }, shell: {} });
    for (const s of [seen.message, seen.detail, ...seen.buttons]) assert.ok(!/[一-鿿]/.test(s), s);
  } finally { i18n.setLang('zh'); }
});

test('startHidden：--hidden 直接静默、不碰 app（Windows 原样）；非 macOS 没参数就不静默', () => {
  const calls = [];
  const spy = new Proxy({}, { get: (_t, k) => () => { calls.push(k); return {}; } });
  assert.equal(login.startHidden({ app: spy, argv: ['x', '--hidden'], platform: 'win32' })(), true);
  assert.equal(login.startHidden({ app: spy, argv: ['x'], platform: 'win32' })(), false);
  assert.equal(login.startHidden({ app: spy, argv: ['x', '--hidden'], platform: 'darwin' })(), true);
  assert.deepEqual(calls, []);
});

test('startHidden：macOS 在 app ready 之前不读登录项（读了不准），ready 之后读一次并记住', () => {
  let ready = false, reads = 0;
  const app = {
    isReady: () => ready,
    getLoginItemSettings() { reads += 1; if (!ready) throw new Error('not ready'); return { wasOpenedAtLogin: true }; },
  };
  const hidden = login.startHidden({ app, argv: ['x'], platform: 'darwin' });
  assert.equal(hidden(), false, 'ready 之前只看命令行');
  assert.equal(reads, 0, 'ready 之前不去读');
  ready = true;
  assert.equal(hidden(), true, '被登录拉起：静默');
  assert.equal(hidden(), true);
  assert.equal(reads, 1, '读一次就记住');
});
