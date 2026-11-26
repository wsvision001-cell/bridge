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

// 每个用例建的临时下载目录：跑完统一删掉，别在系统临时目录里越积越多
const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-macupd-')); dirs.push(d); return d; };
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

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

test('parseRelease：站内路径只收 /client/mac/ 下面、不带 % 的；直链不收带账号密码的', () => {
  const p = (downloadPath) => upd.parseRelease({ version: '1', downloadPath }).downloadPath;
  assert.equal(p('/client/mac/Bridge-1.zip'), '/client/mac/Bridge-1.zip');
  assert.equal(p('/d'), undefined, '能力基址下的别的接口不收');
  assert.equal(p('/sessions/x'), undefined);
  assert.equal(p('/client/mac/'), undefined);
  assert.equal(p('/client/mac/%2e%2e/%2e%2e/x'), undefined, '编码过的 ../ 不收');
  assert.equal(p('/client/mac/a%2Fb'), undefined);
  assert.equal(p('/client/mac/../x'), undefined);
  assert.equal(p('/client/mac//x'), undefined);
  assert.equal(p('/client/macx/a'), undefined);
  const u = (downloadUrl) => upd.parseRelease({ version: '1', downloadUrl }).downloadUrl;
  assert.equal(u('https://user:pw@example.invalid/x.zip'), undefined);
  assert.equal(u('https://user@example.invalid/x.zip'), undefined);
  assert.equal(u('https://:pw@example.invalid/x.zip'), undefined);
  assert.equal(u('https://example.invalid/x.zip'), 'https://example.invalid/x.zip');
});

test('redact：/d/<令牌> 段一律抹掉，基址里的令牌单独出现也抹掉', () => {
  const token = 'Abc_def-0123456789xyz';
  const base = 'https://s.invalid/d/' + token;
  assert.equal(upd.redact('fetch failed: ' + base + '/client/mac/x.zip'), 'fetch failed: https://s.invalid/d/…/client/mac/x.zip');
  assert.equal(upd.redact('"https://s.invalid/d/zz9.y"'), '"https://s.invalid/d/…"');
  assert.equal(upd.redact('token=' + token + ' in query', base), 'token=… in query');
  assert.equal(upd.redact('a/d/t b', 'https://s.invalid/d/t'), 'a/d/… b', '太短的令牌不按字面替换，只认 /d/ 段');
  assert.equal(upd.redact(undefined), '');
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
// showMessageBox(o, h)：自定弹窗怎么回（默认一律回 response）
function harness({ platform = 'darwin', current = '1.0.0', serverJson = { version: '1.1.0', downloadUrl: 'https://example.invalid/Bridge.zip' }, response = 0, fetchImpl, showMessageBox } = {}) {
  const h = { state: { state: 'none' }, boxes: [], opened: [], shown: [], quits: 0, changes: 0, notes: [], logs: [], downloads: tmp(), base: 'https://s.invalid/d/tok' };
  const fetchDefault = async (url) => {
    if (String(url).includes('/client/mac/version')) {
      if (serverJson === 404) return { status: 404, ok: false };
      return { status: 200, ok: true, json: async () => serverJson };
    }
    throw new Error('不该请求 ' + url);
  };
  h.flow = upd.createFlow({
    app: { getPath: () => h.downloads },
    dialog: { showMessageBox: async (o) => { h.boxes.push(o); return showMessageBox ? showMessageBox(o, h) : { response }; } },
    shell: { openExternal: async (u) => { h.opened.push(u); }, showItemInFolder: (f) => { h.shown.push(f); } },
    state: () => h.state,
    record: (check, { quiet = false } = {}) => macApp.manualUpdate({ check, set: (n) => (h.state = n), current: () => h.state, notify: quiet ? null : (n) => h.notes.push(n) }),
    version: () => current,
    base: () => h.base,
    fetchImpl: fetchImpl || fetchDefault,
    log: (m) => h.logs.push(m),
    onQuit: () => { h.quits += 1; },
    onChange: () => { h.changes += 1; },
    platform,
  });
  return h;
}

// 版本接口回 release，下载接口回 body
const server = (release, body = 'zip', urls = []) => async (url) => {
  urls.push(String(url));
  if (String(url).includes('/client/mac/version')) return { status: 200, ok: true, json: async () => release };
  return { status: 200, ok: true, body: new Response(body).body };
};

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
  const urls = [];
  const fetchImpl = server({ version: '1.1.0', downloadPath: '/client/mac/download', fileName: 'Bridge-1.1.0.zip', sha256: sha('fake-zip-content') }, 'fake-zip-content', urls);
  const h = harness({ fetchImpl, response: 0 });
  await h.flow.poll();
  const r = await h.flow.open();
  assert.equal(r.ok, true);
  assert.equal(r.verified, true);
  assert.ok(urls.includes('https://s.invalid/d/tok/client/mac/download'));
  assert.deepEqual(h.opened, [], '带令牌的地址不交给浏览器');
  assert.equal(fs.readFileSync(r.file, 'utf8'), 'fake-zip-content');
  assert.deepEqual(h.shown, [r.file]);
  assert.deepEqual(fs.readdirSync(h.downloads), ['Bridge-1.1.0.zip']);
  assert.equal(h.boxes.at(-1).buttons.length, 2, '有「退出 Bridge」按钮');
  assert.doesNotMatch(h.boxes.at(-1).detail, /没有经过完整性校验/);
  assert.equal(h.quits, 1, '点了第一个按钮 = 退出');
  assert.ok(!h.flow.trayItem().disabled, '下完了面板那条恢复可点');
  assert.ok(h.changes >= 2, '下载开始 / 结束都刷新面板');
});

test('下载：校验不过 / 请求失败都不留半截文件，并如实报错', async () => {
  const mk = (hash, status = 200) => async (url) => {
    if (String(url).includes('/client/mac/version')) return { status: 200, ok: true, json: async () => ({ version: '1.1.0', downloadPath: '/client/mac/d', fileName: 'B.zip', sha256: hash }) };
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

test('freeName：同名的 .partial 也算占用；候选用完回 null，不回已存在的名字', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'B.zip.partial'), 'x');
  assert.equal(upd.freeName(dir, 'B.zip'), 'B (2).zip', '另一次下载正在写 B.zip.partial');
  fs.writeFileSync(path.join(dir, 'B.zip'), 'x');
  fs.writeFileSync(path.join(dir, 'B (2).zip'), 'x');
  fs.writeFileSync(path.join(dir, 'B (3).zip'), 'x');
  assert.equal(upd.freeName(dir, 'B.zip', { limit: 4 }), null);
  assert.equal(upd.freeName(dir, 'B.zip', { limit: 5 }), 'B (4).zip');
});

test('downloadFile：.partial 独占创建（被别人抢先建了就失败、也不删它）；落盘时不覆盖期间冒出来的同名文件', async () => {
  const dir = tmp();
  const body = (s) => ({ status: 200, ok: true, body: new Response(s).body });
  // 挑完名字、等响应时有人建了同名 .partial
  const racing = async () => { fs.writeFileSync(path.join(dir, 'R.zip.partial'), 'theirs'); return body('new'); };
  await assert.rejects(upd.downloadFile({ fetchImpl: racing, url: 'https://s.invalid/x', dir, name: 'R.zip' }), (e) => e.code === 'EEXIST');
  assert.equal(fs.readFileSync(path.join(dir, 'R.zip.partial'), 'utf8'), 'theirs');
  // 下载期间有人建了同名正式文件：另起名字落盘
  const late = async () => { fs.writeFileSync(path.join(dir, 'L.zip'), 'mine'); return body('new'); };
  const r = await upd.downloadFile({ fetchImpl: late, url: 'https://s.invalid/x', dir, name: 'L.zip' });
  assert.equal(fs.readFileSync(path.join(dir, 'L.zip'), 'utf8'), 'mine', '已有文件不被覆盖');
  assert.equal(path.basename(r.file), 'L (2).zip');
  assert.equal(fs.readFileSync(r.file, 'utf8'), 'new');
  assert.ok(!fs.existsSync(path.join(dir, 'L.zip.partial')));
  // 名字全被占了：报错，不回一个已存在的名字
  const full = tmp();
  fs.writeFileSync(path.join(full, 'F.zip'), 'x');
  for (let n = 2; n < 1000; n++) fs.writeFileSync(path.join(full, `F (${n}).zip`), 'x');
  await assert.rejects(upd.downloadFile({ fetchImpl: async () => body('new'), url: 'https://s.invalid/x', dir: full, name: 'F.zip' }), /同名的文件太多/);
  assert.equal(fs.readFileSync(path.join(full, 'F (999).zip'), 'utf8'), 'x');
});

test('没有 sha256：不当作已校验，记日志并在完成提示里说明', async () => {
  // 「现已推出」点「下载新版」，「已下载」点「好」
  const h2 = harness({ fetchImpl: server({ version: '1.1.0', downloadPath: '/client/mac/download', fileName: 'N.zip' }), showMessageBox: (o) => ({ response: /现已推出/.test(o.message) ? 0 : 1 }) });
  await h2.flow.poll();
  const done = await h2.flow.open();
  assert.equal(done.ok, true);
  assert.equal(done.verified, false);
  assert.ok(h2.logs.some((m) => /没有提供 sha256，未校验/.test(m)));
  assert.match(h2.boxes.at(-1).detail, /没有经过完整性校验/);
  const { verified } = await upd.downloadFile({ fetchImpl: async () => ({ status: 200, ok: true, body: new Response('x').body }), url: 'https://s.invalid/x', dir: tmp(), name: 'V.zip' });
  assert.equal(verified, false);
});

test('下载失败 / 检查失败：日志和弹窗里的错误文字都不带 /d/<令牌>', async () => {
  const token = 'Secret-token_0123456789';
  const leak = (url) => { throw new TypeError('fetch failed for ' + url + ' (' + token + ')'); };
  const fetchImpl = async (url) => {
    if (String(url).includes('/client/mac/version')) return { status: 200, ok: true, json: async () => ({ version: '1.1.0', downloadPath: '/client/mac/download', sha256: 'a'.repeat(64) }) };
    return leak(url);
  };
  const h = harness({ fetchImpl, response: 0 });
  h.base = 'https://s.invalid/d/' + token;
  await h.flow.poll();
  const r = await h.flow.open();
  assert.equal(r.ok, false);
  const seen = [...h.logs, h.boxes.at(-1).detail, r.error].join('\n');
  assert.ok(!seen.includes(token), seen);
  assert.match(seen, /\/d\/…\/client\/mac\/download/);

  const c = harness({ fetchImpl: async (url) => leak(url) });
  c.base = 'https://s.invalid/d/' + token;
  const cr = await c.flow.checkNow();
  assert.equal(cr.ok, false);
  const seen2 = [...c.logs, c.boxes[0].detail, cr.error].join('\n');
  assert.ok(!seen2.includes(token), seen2);
  assert.ok(c.logs.some((m) => /检查更新失败/.test(m)), 'checkNow 的失败也记日志');
});

test('后台定时检查失败：poll 往外抛的错误已抹掉令牌，watchManualUpdate 写进日志的也不带 /d/<令牌>', async () => {
  const token = 'SECRETTOKEN123456';
  const leak = async (url) => { throw new TypeError('request to ' + url + ' failed'); };
  const h = harness({ fetchImpl: leak });
  h.base = 'https://s.invalid/d/' + token;
  await assert.rejects(h.flow.poll(), (error) => {
    assert.ok(!error.message.includes(token), error.message);
    assert.match(error.message, /request to https:\/\/s\.invalid\/d\/…\/client\/mac\/version/);
    return true;
  });

  // 照 main 的接法：watchManualUpdate 的 run 就是 poll，失败时它只记 error.message
  const logs = [];
  const logged = new Promise((resolve) => {
    const w = macApp.watchManualUpdate({
      run: () => h.flow.poll(),
      log: (m) => { logs.push(m); w.dispose(); resolve(); },
      firstDelayMs: 1, everyMs: 3600_000, platform: 'darwin',
    });
  });
  await logged;
  assert.equal(logs.length, 1);
  assert.match(logs[0], /检查新版失败/);
  assert.ok(!logs[0].includes(token), logs[0]);
  assert.ok(!h.logs.join('\n').includes(token), h.logs.join('\n'));
});

test('「现已推出」弹窗开着时再点：不叠第二个弹窗，也不会下两次；关掉后可以再点', async () => {
  let answer;
  const urls = [];
  const fetchImpl = server({ version: '1.1.0', downloadPath: '/client/mac/download', fileName: 'M.zip', sha256: sha('m') }, 'm', urls);
  const h = harness({ fetchImpl, showMessageBox: (o) => (/现已推出/.test(o.message) ? new Promise((r) => { answer = r; }) : { response: 1 }) });
  await h.flow.poll();
  const offers = () => h.boxes.filter((b) => /现已推出/.test(b.message)).length;
  const first = h.flow.open();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await h.flow.open(), { ok: true, busy: true });
  assert.deepEqual(await h.flow.checkNow(), { ok: true, busy: true }, '菜单里的「检查更新…」也不叠');
  assert.equal(offers(), 1);
  answer({ response: 0 });
  const r = await first;
  assert.equal(r.ok, true);
  assert.equal(urls.filter((u) => u.includes('/client/mac/download')).length, 1);
  const again = h.flow.open();
  await new Promise((r2) => setImmediate(r2));
  assert.equal(offers(), 2);
  answer({ response: 1 });
  assert.equal((await again).started, false);
});

test('弹窗开着时服务器断开 / 换了：不拿旧发布信息去下载，说清楚原因', async () => {
  for (const [next, re, code] of [['', /没有连接服务器/, 'not-connected'], ['https://other.invalid/d/zzz', /服务器已经换了/, 'server-changed']]) {
    const urls = [];
    const h = harness({
      fetchImpl: server({ version: '1.1.0', downloadPath: '/client/mac/download' }, 'x', urls),
      showMessageBox: (o, hh) => { if (/现已推出/.test(o.message)) hh.base = next; return { response: 0 }; },
    });
    await h.flow.poll();
    const r = await h.flow.open();
    assert.equal(r.ok, false);
    assert.equal(r.error, code);
    assert.equal(h.boxes.at(-1).type, 'error');
    assert.match(h.boxes.at(-1).detail, re);
    assert.ok(!urls.some((u) => u.includes('/client/mac/download')), '没有发下载请求');
    assert.deepEqual(fs.readdirSync(h.downloads), []);
  }
});

test('registerIpc：只在 macOS 上注册 mac-update:check，处理函数就是 checkNow', async () => {
  const mk = () => { const handlers = {}; return { handlers, handle: (ch, fn) => { handlers[ch] = fn; } }; };
  const win = mk();
  assert.equal(harness({ platform: 'win32' }).flow.registerIpc(win), false);
  assert.deepEqual(win.handlers, {});
  const mac = mk();
  const h = harness({ serverJson: { version: '1.0.0' } });
  assert.equal(h.flow.registerIpc(mac), true);
  assert.deepEqual(Object.keys(mac.handlers), ['mac-update:check']);
  const r = await mac.handlers['mac-update:check']();
  assert.equal(r.status, 'latest');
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
    // 断开 / 换了服务器、没有校验码时的几句
    const gone = harness({ fetchImpl: server({ version: '1.1.0', downloadPath: '/client/mac/download' }), showMessageBox: (o, hh) => { hh.base = ''; return { response: 0 }; } });
    await gone.flow.poll();
    await gone.flow.open();
    const moved = harness({ fetchImpl: server({ version: '1.1.0', downloadPath: '/client/mac/download' }), showMessageBox: (o, hh) => { hh.base = 'https://other.invalid/d/zzz'; return { response: 0 }; } });
    await moved.flow.poll();
    await moved.flow.open();
    const plain = harness({ fetchImpl: server({ version: '1.1.0', downloadPath: '/client/mac/download' }), response: 1 });
    await plain.flow.poll();
    await plain.flow.open();
    const boxes = [h, u, gone, moved, plain].flatMap((x) => x.boxes);
    const all = [item.label, item.sub, ...boxes.flatMap((b) => [b.message, b.detail, ...b.buttons])];
    all.push(i18n.tc(upd.MENU_CONTEXT, '服务器没有提供校验码，这个文件没有经过完整性校验。'), i18n.tc(upd.MENU_CONTEXT, '下载文件夹里同名的文件太多，请清理后再试'));
    assert.deepEqual(all.filter((s) => /[一-鿿]/.test(s)), []);
  } finally { i18n.setLang('zh'); }
});
