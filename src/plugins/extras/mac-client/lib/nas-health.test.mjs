// NAS 连通性：探测的分类、缓存与去重、哪些范围管着哪些路径、通知去抖与恢复
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createNasHealth, makeProbe, tcpReach, NAS_DOWN_TEXT } from './nas-health.mjs';

const SC = (id, path, extra = {}) => ({ id, kind: 'rule', path, share: '\\\\nas\\s', host: 'nas', addrs: ['10.0.0.9'], ...extra });

function build(over = {}) {
  const t = { now: 1_000_000 };
  const calls = [];
  const notes = [];
  const changes = [];
  const results = over.results || {};
  const h = createNasHealth({
    scopes: () => over.scopes || [SC('a', '\\\\nas\\s\\work'), SC('b', '\\\\nas\\s\\other')],
    probe: async (s) => { calls.push(s.id); if (over.delay) await over.delay(); const r = results[s.id] ?? 'ok'; if (r instanceof Error) throw r; return r; },
    now: () => t.now,
    notify: (n) => notes.push(n),
    onChange: () => changes.push(t.now),
    warn: () => {},
    intervalMs: 0,
    ...over.opts,
  });
  return { h, t, calls, notes, results, changes };
}

test('检查结果按状态缓存：通的 20 秒、不通的 10 秒；force 无视缓存', async () => {
  const { h, t, calls, results } = build();
  assert.equal((await h.check('a')).state, 'ok');
  await h.check('a');
  assert.equal(calls.length, 1, '第二次走缓存');
  t.now += 21_000;
  await h.check('a');
  assert.equal(calls.length, 2);
  results.a = 'down';
  await h.check('a', { force: true });
  assert.equal(h.stateOf('a').state, 'down');
  t.now += 5_000;
  await h.check('a');
  assert.equal(calls.length, 3, '不通的在 10 秒内也走缓存');
  t.now += 6_000;
  await h.check('a');
  assert.equal(calls.length, 4);
});

test('同一范围并发检查只探测一次', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { h, calls } = build({ delay: () => gate });
  const ps = [h.check('a'), h.check('a'), h.check('a')];
  release();
  await Promise.all(ps);
  assert.equal(calls.length, 1);
});

test('探测自己出错（抛了）：当作「不知道」，不当作不通，也不累计失败', async () => {
  const { h, results, notes } = build();
  results.a = new Error('炸了');
  assert.equal((await h.check('a', { force: true })).state, 'unknown');
  assert.equal((await h.check('a', { force: true })).state, 'unknown');
  assert.equal(notes.length, 0);
  assert.equal(h.snapshot().down.length, 0);
});

test('不在范围表里的 id：回 unknown，不探测', async () => {
  const { h, calls } = build();
  assert.equal((await h.check('nope')).state, 'unknown');
  assert.equal(calls.length, 0);
});

test('scopesFor：按前缀整段匹配，不分大小写，认别名写法；不相干的路径没有范围', () => {
  const { h } = build({
    scopes: [SC('r', 'D:\\nas-link\\proj', { alts: ['\\\\nas\\s\\proj'] }), { id: 'members', kind: 'members', path: 'D:\\users', share: '\\\\nas\\u', host: 'nas', addrs: [] }],
  });
  assert.deepEqual(h.scopesFor('d:\\NAS-LINK\\proj\\a\\b').map((s) => s.id), ['r']);
  assert.deepEqual(h.scopesFor('\\\\NAS\\S\\proj\\x').map((s) => s.id), ['r']);
  assert.deepEqual(h.scopesFor('D:\\nas-link\\proj2').map((s) => s.id), [], '整段匹配');
  assert.deepEqual(h.scopesFor('D:\\users\\alice\\x').map((s) => s.id), ['members']);
  assert.deepEqual(h.scopesFor('E:\\local').map((s) => s.id), []);
  assert.deepEqual(h.scopesFor('').map((s) => s.id), []);
  assert.deepEqual(h.scopesFor('/Users/x').map((s) => s.id), []);
});

test('downFor：只看管着这条路径的范围；别的范围不通不影响它', async () => {
  const { h, results } = build();
  results.b = 'down';
  assert.equal((await h.downFor('\\\\nas\\s\\work\\x')).length, 0);
  assert.equal((await h.downFor('\\\\nas\\s\\other\\x')).length, 1);
  assert.equal((await h.downFor('\\\\nas\\s\\other\\x'))[0].id, 'b');
});

test('通知去抖：连着两次探测不通才报，同一原因只报一次；全部恢复后报一次「已恢复」', async () => {
  const { h, t, notes, results, changes } = build();
  results.a = 'down';
  await h.tick();
  assert.equal(notes.length, 0, '第一次不通先不吵');
  assert.equal(h.snapshot().down.length, 1, '但页面上已经标红');
  t.now += 15_000;
  await h.tick();
  assert.equal(notes.length, 1);
  assert.equal(notes[0].level, 'error');
  assert.match(notes[0].title, /NAS 连不上/);
  assert.match(notes[0].title, /\\\\nas\\s/);
  assert.match(notes[0].body, /检查 NAS/);
  for (let i = 0; i < 4; i++) { t.now += 15_000; await h.tick(); }
  assert.equal(notes.length, 1, '一直不通也不刷屏');
  results.a = 'ok';
  t.now += 15_000;
  await h.tick();
  assert.equal(notes.length, 2);
  assert.match(notes[1].title, /已恢复/);
  assert.equal(notes[1].level, 'info');
  t.now += 15_000;
  await h.tick();
  assert.equal(notes.length, 2, '恢复只报一次');
  assert.ok(changes.length >= 2, '状态变化通知页面刷新');
});

test('同一个共享下好几个范围都不通：只报一条；只闪了一次就好了：一条都不报', async () => {
  const { h, t, notes, results } = build();
  results.a = 'down'; results.b = 'down';
  await h.tick(); t.now += 15_000; await h.tick();
  assert.equal(notes.length, 1);
  const flap = build();
  flap.results.a = 'down';
  await flap.h.tick();
  flap.results.a = 'ok';
  flap.t.now += 15_000;
  await flap.h.tick();
  assert.equal(flap.notes.length, 0, '没报过不通，也就不报恢复');
});

test('「不知道」不改变已有的通知状态：不通的报过以后碰到一次 unknown 不算恢复', async () => {
  const { h, t, notes, results } = build();
  results.a = 'down';
  await h.tick(); t.now += 15_000; await h.tick();
  assert.equal(notes.length, 1);
  results.a = new Error('x');
  t.now += 15_000; await h.tick();
  assert.equal(notes.length, 1);
});

test('范围表变了（规则删了）：对应的记录清掉，不再报', async () => {
  const state = { scopes: [SC('a', '\\\\nas\\s\\work')] };
  const notes = [];
  const t = { now: 5 };
  const h = createNasHealth({ scopes: () => state.scopes, probe: async () => 'down', now: () => t.now, notify: (n) => notes.push(n), intervalMs: 0, warn: () => {} });
  await h.tick(); t.now += 15_000; await h.tick();
  assert.equal(notes.length, 1);
  state.scopes = [];
  t.now += 15_000; await h.tick();
  assert.equal(h.snapshot().scopes.length, 0);
  assert.equal(h.snapshot().down.length, 0);
});

test('notify 自己抛错不影响探测', async () => {
  const t = { now: 1 };
  const h = createNasHealth({ scopes: () => [SC('a', '\\\\nas\\s\\w')], probe: async () => 'down', now: () => t.now, notify: () => { throw new Error('x'); }, intervalMs: 0, warn: () => {} });
  await h.tick(); t.now += 15_000; await h.tick();
  assert.equal(h.stateOf('a').state, 'down');
});

test('提示文字：统一的中文一句', () => {
  assert.equal(NAS_DOWN_TEXT, '工作空间所在的 NAS 无法访问，请管理员检查');
});

// ── 真探测的分类 ──
test('makeProbe：tcp 连不上直接判不通，不碰文件系统（免得 SMB 卡住占线程池）', async () => {
  let statCalls = 0;
  const probe = makeProbe({ tcp: async () => false, stat: async () => { statCalls++; }, limiterFor: null });
  assert.equal(await probe(SC('a', '\\\\nas\\s\\w')), 'down');
  assert.equal(statCalls, 0);
});

test('makeProbe：tcp 通再 stat；stat 成功 ok，失败（有错误码）down，没错误码的内部错 unknown，tcp 自己抛错就跳过它直接 stat', async () => {
  const mk = (stat, tcp = async () => true) => makeProbe({ tcp, stat });
  assert.equal(await mk(async () => ({}))(SC('a', '\\\\nas\\s\\w')), 'ok');
  assert.equal(await mk(async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); })(SC('a', '\\\\nas\\s\\w')), 'down');
  assert.equal(await mk(async () => { throw Object.assign(new Error('x'), { code: 'EHOSTUNREACH' }); })(SC('a', '\\\\nas\\s\\w')), 'down');
  assert.equal(await mk(async () => { throw new TypeError('bug'); })(SC('a', '\\\\nas\\s\\w')), 'unknown');
  assert.equal(await mk(async () => ({}), async () => { throw new Error('dns'); })(SC('a', '\\\\nas\\s\\w')), 'ok');
});

test('makeProbe：stat 超时算不通；限流器排队满了（它自己的忙）算不知道；主机名带 @ 的（WebDAV）不做 tcp', async () => {
  const hang = () => new Promise(() => {});
  const slow = makeProbe({ tcp: async () => true, stat: hang, statMs: 30 });
  assert.equal(await slow(SC('a', '\\\\nas\\s\\w')), 'down');
  const calls = [];
  const dav = makeProbe({ tcp: async (...a) => { calls.push(a); return false; }, stat: async () => ({}) });
  assert.equal(await dav(SC('a', '\\\\h@SSL\\DavWWWRoot\\x', { host: 'h@SSL' })), 'ok');
  assert.equal(calls.length, 0);
  // 同一个共享的 stat 一个都没返回：排队的第 5 个起被限流器直接拒绝（EBUSY / busy）→ unknown
  const jam = makeProbe({ tcp: async () => true, stat: hang, statMs: 5000 });
  const pending = [];
  for (let i = 0; i < 6; i++) pending.push(jam(SC('a' + i, '\\\\nas\\s\\w' + i)));
  const last = await pending[5];
  assert.equal(last, 'unknown');
});

test('makeProbe：不同共享各有各的限流器，一个卡住不拖别的', async () => {
  const hang = () => new Promise(() => {});
  const stat = async (p) => { if (p.includes('dead')) return hang(); return {}; };
  const probe = makeProbe({ tcp: async () => true, stat, statMs: 40 });
  const dead = probe(SC('d', '\\\\dead\\s\\x', { share: '\\\\dead\\s', host: 'dead' }));
  const alive = await probe(SC('o', '\\\\ok\\s\\x', { share: '\\\\ok\\s', host: 'ok' }));
  assert.equal(alive, 'ok');
  assert.equal(await dead, 'down');
});

test('tcpReach：连得上回 true，连不上或超时回 false', async () => {
  const srv = net.createServer((s) => s.destroy());
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  assert.equal(await tcpReach(['127.0.0.1'], port, 1000), true);
  await new Promise((r) => srv.close(r));
  assert.equal(await tcpReach(['127.0.0.1'], port, 500), false);
  assert.equal(await tcpReach([], port, 100), false);
});
