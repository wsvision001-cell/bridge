'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const upd = require('./mac-update.cjs');
const macApp = require('./mac-app.cjs');
const i18n = require('../i18n.cjs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-macupd-'));

test('parseRelease：只认约定的形状，下载地址只收 https 直链与站内相对路径', () => {
  assert.equal(upd.parseRelease(null), null);
  assert.equal(upd.parseRelease({}), null);
  assert.equal(upd.parseRelease({ version: '../x' }), null);
  assert.deepEqual(upd.parseRelease({ version: '1.2.3' }), { version: '1.2.3' });
  const full = upd.parseRelease({ version: '1.2.3', downloadUrl: 'https://example.invalid/Bridge.zip', downloadPath: '/client/mac/download', fileName: 'Bridge-1.2.3.zip', sha256: 'A'.repeat(64), size: 10, notes: 'x' });
  assert.equal(full.downloadUrl, 'https://example.invalid/Bridge.zip');
  assert.equal(full.downloadPath, '/client/mac/download');
  assert.equal(full.sha256, 'a'.repeat(64));
  assert.equal(upd.parseRelease({ version: '1', downloadUrl: 'http://example.invalid/x' }).downloadUrl, undefined, 'http 不收');
  assert.equal(upd.parseRelease({ version: '1', downloadUrl: 'file:///etc/passwd' }).downloadUrl, undefined);
  assert.equal(upd.parseRelease({ version: '1', downloadPath: '/../etc' }).downloadPath, undefined);
  assert.equal(upd.parseRelease({ version: '1', downloadPath: '//evil.invalid/x' }).downloadPath, undefined);
  assert.equal(upd.parseRelease({ version: '1', downloadPath: 'https://evil.invalid/x' }).downloadPath, undefined);
  assert.equal(upd.parseRelease({ version: '1', fileName: '../../x' }).fileName, undefined);
});

test('lookup：新 / 同 / 旧 / 服务端没有这个接口', async () => {
  const seen = [];
  const mk = (raw) => async (p) => { seen.push(p); return raw; };
  const a = await upd.lookup({ fetchJson: mk({ version: '1.3.0' }), current: '1.2.0' });
  assert.equal(a.status, 'available');
  assert.equal(seen[0], '/client/mac/version?current=1.2.0');
  assert.equal((await upd.lookup({ fetchJson: mk({ version: '1.2.0' }), current: '1.2.0' })).status, 'latest');
  assert.equal((await upd.lookup({ fetchJson: mk({ version: '1.1.0' }), current: '1.2.0' })).status, 'latest');
  assert.equal((await upd.lookup({ fetchJson: mk(null), current: '1.2.0' })).status, 'unknown');
  await assert.rejects(upd.lookup({ fetchJson: async () => { throw new Error('断网'); }, current: '1' }), /断网/);
});

test('httpJson：404 / 501 = 没有接口（null），其它失败抛；没配对抛', async () => {
  const res = (status, body) => async () => ({ status, ok: status >= 200 && status < 300, json: async () => body });
  const base = () => 'https://s.invalid/d/t';
  assert.equal(await upd.httpJson({ base, fetchImpl: res(404) })('/x'), null);
  assert.equal(await upd.httpJson({ base, fetchImpl: res(501) })('/x'), null);
  assert.equal(await upd.httpJson({ base, fetchImpl: res(410) })('/x'), null);
  assert.deepEqual(await upd.httpJson({ base, fetchImpl: res(200, { a: 1 }) })('/x'), { a: 1 });
  await assert.rejects(upd.httpJson({ base, fetchImpl: res(500) })('/x'), /500/);
  await assert.rejects(upd.httpJson({ base: () => '' })('/x'));
});

test('取不到 Mac 版信息时 manualUpdate 保持原状、不通知（安静）', async () => {
  const state = { state: 'none' };
  let sets = 0, notes = 0;
  const r = await macApp.manualUpdate({ check: async () => upd.toCheck({ status: 'unknown', current: '1' }), set: () => { sets += 1; }, current: () => state, notify: () => { notes += 1; } });
  assert.equal(r, state);
  assert.equal(sets + notes, 0);
});

// —— 流程 ——
function harness({ platform = 'darwin', current = '1.0.0', serverJson = { version: '1.1.0', downloadUrl: 'https://example.invalid/Bridge.zip' }, response = 0, fetchImpl } = {}) {
  const h = { state: { state: 'none' }, boxes: [], opened: [], shown: [], quits: 0, changes: 0, notes: [], downloads: tmp() };
  const fetchDefault = async (url) => {
    if (String(url).includes('/client/mac/version')) {
      if (serverJson === 404) return { status: 404, ok: false };
      return { status: 200, ok: true, json: async () => serverJson };
    }
    throw new Error('不该请求 ' + url);
  };
  h.flow = upd.createFlow({
    app: { getPath: () => h.downloads },
    dialog: { showMessageBox: async (o) => { h.boxes.push(o); return { response }; } },
    shell: { openExternal: async (u) => { h.opened.push(u); }, showItemInFolder: (f) => { h.shown.push(f); } },
    state: () => h.state,
    record: (check, { quiet = false } = {}) => macApp.manualUpdate({ check, set: (n) => (h.state = n), current: () => h.state, notify: quiet ? null : (n) => h.notes.push(n) }),
    version: () => current,
    base: () => 'https://s.invalid/d/tok',
    fetchImpl: fetchImpl || fetchDefault,
    onQuit: () => { h.quits += 1; },
    onChange: () => { h.changes += 1; },
    platform,
  });
  return h;
}

test('非 macOS：整套流程是空操作', async () => {
  const h = harness({ platform: 'win32' });
  assert.equal(await h.flow.poll(), null);
  assert.equal(h.flow.trayItem(), null);
  assert.equal((await h.flow.open()).ok, false);
  assert.equal((await h.flow.checkNow()).ok, false);
  assert.equal(h.boxes.length, 0);
});

test('poll：有新版 → 记状态 + 通知一次 + 菜单栏面板出现一条提示；没有 Mac 信息 → 什么都没有', async () => {
  const h = harness();
  await h.flow.poll();
  await h.flow.poll();
  assert.equal(h.state.state, 'manual');
  assert.equal(h.state.release.version, '1.1.0');
  assert.equal(h.notes.length, 1, '同一版只通知一次');
  const item = h.flow.trayItem();
  assert.equal(item.id, upd.ITEM_ID);
  assert.match(item.label, /1\.1\.0/);
  assert.match(item.sub, /Bridge\.app/);

  const quiet = harness({ serverJson: 404 });
  await quiet.flow.poll();
  assert.equal(quiet.notes.length, 0);
  assert.equal(quiet.flow.trayItem(), null);
  assert.deepEqual(quiet.state, { state: 'none' });
});

test('已经换上新版后：旧的 manual 状态不再出提示', () => {
  const h = harness({ current: '1.1.0' });
  h.state = { state: 'manual', version: '1.1.0', release: { version: '1.1.0' } };
  assert.equal(h.flow.trayItem(), null);
});

test('open（直链）：先讲清楚怎么替换，点「下载新版」才交给浏览器；点「稍后」什么都不做', async () => {
  const h = harness({ response: 0 });
  await h.flow.poll();
  const r = await h.flow.open();
  assert.equal(r.started, true);
  assert.deepEqual(h.opened, ['https://example.invalid/Bridge.zip']);
  assert.match(h.boxes[0].detail, /退出/);
  assert.match(h.boxes[0].detail, /Bridge\.app/);
  assert.match(h.boxes[0].detail, /应用程序/);

  const later = harness({ response: 1 });
  await later.flow.poll();
  await later.flow.open();
  assert.deepEqual(later.opened, []);
});

test('open（没有可下的包）：只说怎么换，不给下载按钮', async () => {
  const h = harness({ serverJson: { version: '1.1.0' } });
  await h.flow.poll();
  await h.flow.open();
  assert.equal(h.boxes[0].buttons.length, 1);
  assert.match(h.boxes[0].detail, /还没有提供/);
  assert.deepEqual(h.opened, []);
});

test('open（站内路径）：壳自己下到下载文件夹、校验、在访达里显示，再提示退出替换', async () => {
  const body = Buffer.from('fake-zip-content');
  const sha = crypto.createHash('sha256').update(body).digest('hex');
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    if (String(url).includes('/client/mac/version')) return { status: 200, ok: true, json: async () => ({ version: '1.1.0', downloadPath: '/client/mac/download', fileName: 'Bridge-1.1.0.zip', sha256: sha }) };
    return { status: 200, ok: true, body: new Response(body).body };
  };
  const h = harness({ fetchImpl, response: 0 });
  await h.flow.poll();
  const r = await h.flow.open();
  assert.equal(r.ok, true);
  assert.ok(urls.includes('https://s.invalid/d/tok/client/mac/download'));
  assert.deepEqual(h.opened, [], '带令牌的地址不交给浏览器');
  assert.equal(fs.readFileSync(r.file, 'utf8'), 'fake-zip-content');
  assert.deepEqual(h.shown, [r.file]);
  assert.deepEqual(fs.readdirSync(h.downloads), ['Bridge-1.1.0.zip']);
  assert.equal(h.boxes.at(-1).buttons.length, 2, '有「退出 Bridge」按钮');
  assert.equal(h.quits, 1, '点了第一个按钮 = 退出');
  assert.ok(!h.flow.trayItem().disabled, '下完了面板那条恢复可点');
  assert.ok(h.changes >= 2, '下载开始 / 结束都刷新面板');
});

test('下载：校验不过 / 请求失败都不留半截文件，并如实报错', async () => {
  const mk = (sha, status = 200) => async (url) => {
    if (String(url).includes('/client/mac/version')) return { status: 200, ok: true, json: async () => ({ version: '1.1.0', downloadPath: '/d', fileName: 'B.zip', sha256: sha }) };
    return { status, ok: status === 200, body: new Response('abc').body };
  };
  for (const fetchImpl of [mk('0'.repeat(64)), mk('0'.repeat(64), 500)]) {
    const h = harness({ fetchImpl });
    await h.flow.poll();
    const r = await h.flow.open();
    assert.equal(r.ok, false);
    assert.deepEqual(fs.readdirSync(h.downloads), []);
    assert.equal(h.boxes.at(-1).type, 'error');
    assert.ok(!h.flow.trayItem().disabled);
  }
});

test('下载文件重名：另起名字，不覆盖用户已有的文件', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'B.zip'), 'x');
  assert.equal(upd.freeName(dir, 'B.zip'), 'B (2).zip');
});

test('checkNow：没有 Mac 版信息时如实说查不到，不说「已是最新」；同版说已是服务器的最新版；有新版走提示', async () => {
  const unknown = harness({ serverJson: 404 });
  await unknown.flow.checkNow();
  const msg = unknown.boxes[0].message + unknown.boxes[0].detail;
  assert.ok(!/已是最新$/.test(unknown.boxes[0].message));
  assert.match(msg, /没能确认/);
  assert.match(msg, /不能自动更新/);
  assert.match(msg, /Bridge\.app/);

  const same = harness({ serverJson: { version: '1.0.0' } });
  await same.flow.checkNow();
  assert.match(same.boxes[0].message, /服务器提供的最新版/);
  assert.match(same.boxes[0].detail, /不能自动更新/);

  const fresh = harness({ response: 1 });
  await fresh.flow.checkNow();
  assert.equal(fresh.state.state, 'manual');
  assert.equal(fresh.notes.length, 0, '用户正看着，不再另发通知');
  assert.match(fresh.boxes[0].message, /1\.1\.0/);

  const down = harness({ fetchImpl: async () => { throw new Error('断网'); } });
  const r = await down.flow.checkNow();
  assert.equal(r.ok, false);
  assert.equal(down.boxes[0].type, 'error');
});

test('英文下弹窗与面板文字不漏中文', async () => {
  i18n.setLang('en');
  try {
    const h = harness({ serverJson: { version: '1.1.0' } });
    await h.flow.poll();
    const item = h.flow.trayItem();
    await h.flow.open();
    const u = harness({ serverJson: 404 });
    await u.flow.checkNow();
    const all = [item.label, item.sub, ...h.boxes.concat(u.boxes).flatMap((b) => [b.message, b.detail, ...b.buttons])];
    assert.deepEqual(all.filter((s) => /[一-鿿]/.test(s)), []);
  } finally { i18n.setLang('zh'); }
});
