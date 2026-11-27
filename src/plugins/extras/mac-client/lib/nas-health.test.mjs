// NAS 连通性：探测的分类、缓存与去重、哪些范围管着哪些路径、通知去抖与恢复
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { createNasHealth, makeProbe, tcpReach, NAS_DOWN_TEXT } from './nas-health.mjs';

const SC = (id, path, extra = {}) => ({ id, kind: 'rule', path, share: '\\\\nas\\s', host: 'nas', addrs: ['192.0.2.9'], ...extra });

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

test('downFor：首次探到不通先快速复探一次再拦；复探通了（偶发抖动）不拦；仍不通才拦，并且与通知同一门槛（连着两次失败）', async () => {
  const seq = ['down', 'ok'];
  const notes = [];
  const probes = [];
  const flap = createNasHealth({ scopes: () => [SC('a', '\\\\nas\\s\\work')], probe: async () => { probes.push(1); return seq.shift() || 'ok'; }, notify: (n) => notes.push(n), intervalMs: 0, warn: () => {} });
  assert.deepEqual(await flap.downFor('\\\\nas\\s\\work\\x'), [], '第一次不通、复探通了：不拦');
  assert.equal(probes.length, 2);
  assert.equal(notes.length, 0);
  assert.equal(flap.stateOf('a').state, 'ok');

  const dead = build({ results: { a: 'down' } });
  const blocked = await dead.h.downFor('\\\\nas\\s\\work\\x');
  assert.equal(blocked.length, 1, '连着两次不通：拦');
  assert.equal(dead.calls.length, 2, '先探一次，不通就马上复探一次');
  assert.equal(dead.h.stateOf('a').fails, 2);
  assert.equal(dead.notes.length, 1, '拦的那一刻就满足通知的门槛，不会出现「拦了人却没通知管理员」');
  await dead.h.downFor('\\\\nas\\s\\work\\x');
  assert.equal(dead.calls.length, 2, '已经确认不通：10 秒内走缓存，不再复探');
});

test('downFor：后台那一轮探到一次不通（fails 1、缓存还没过期）时，用户来的消息也要复探确认，不凭一次失败就拦', async () => {
  const { h, t, results, calls } = build();
  results.a = 'down';
  await h.tick();
  assert.equal(h.stateOf('a').fails, 1);
  results.a = 'ok';
  t.now += 1000;
  assert.deepEqual(await h.downFor('\\\\nas\\s\\work\\x'), []);
  assert.equal(calls.filter((id) => id === 'a').length, 2, '后台一次 + 复探一次');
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

const fakeSock = (behave) => {
  const s = new EventEmitter();
  s.destroyed = false;
  s.destroy = () => { s.destroyed = true; };
  setImmediate(() => behave(s));
  return s;
};

test('tcpReach：任一地址先连上就立刻回 true（不等别的地址超时），并销毁其余连接；全部失败才回 false', async () => {
  const socks = {};
  const connect = ({ host }) => { socks[host] = fakeSock((s) => { if (host === 'good') s.emit('connect'); /* 别的地址一直没有回音 */ }); return socks[host]; };
  const t0 = Date.now();
  assert.equal(await tcpReach(['dead-old-ip', 'good', 'dead2'], 445, 3000, connect), true);
  assert.ok(Date.now() - t0 < 1000, '不能被没有回音的地址拖到超时');
  assert.equal(socks['dead-old-ip'].destroyed, true);
  assert.equal(socks.dead2.destroyed, true);
  const refuse = ({ host }) => fakeSock((s) => s.emit('error', new Error('ECONNREFUSED ' + host)));
  assert.equal(await tcpReach(['a', 'b'], 445, 3000, refuse), false);
  assert.equal(await tcpReach(['a', 'b'], 445, 60, () => fakeSock(() => {})), false, '全部没有回音：超时后回 false');
});

test('makeProbe：所有共享合起来的 stat 并发有全局上限（默认 2），免得占满 libuv 线程池；排队等不到位子算 unknown，不冤枉成 down', async () => {
  let active = 0;
  let peak = 0;
  const stat = async () => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 25)); active--; };
  const probe = makeProbe({ tcp: async () => true, stat, statMs: 2000 });
  const res = await Promise.all(Array.from({ length: 8 }, (_, i) => probe(SC('s' + i, `\\\\nas${i}\\s${i}\\x`, { share: `\\\\nas${i}\\s${i}`, host: 'nas' + i }))));
  assert.deepEqual(res, Array(8).fill('ok'));
  assert.ok(peak <= 2, '最多同时 2 个 stat，实际 ' + peak);
  // 两个共享的 stat 一直挂着、占满了全局名额：第三个共享排不上队，这是我们自己忙，不是它不通
  const hang = new Promise(() => {});
  const stuck = makeProbe({ tcp: async () => true, stat: async (p) => (p.includes('dead') ? hang : {}), statMs: 60 });
  const d1 = stuck(SC('d1', '\\\\dead1\\s\\x', { share: '\\\\dead1\\s', host: 'dead1' }));
  const d2 = stuck(SC('d2', '\\\\dead2\\s\\x', { share: '\\\\dead2\\s', host: 'dead2' }));
  assert.equal(await stuck(SC('o', '\\\\ok\\s\\x', { share: '\\\\ok\\s', host: 'ok' })), 'unknown');
  assert.equal(await d1, 'down');
  assert.equal(await d2, 'down');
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

test('同共享 SMB 挂死：复探与后续探测不抢占第二个全局名额，排在自家挂死 stat 后面仍判 down 且不连累别的共享', async () => {
  let deadStats = 0;
  const hang = () => new Promise(() => {});
  const notes = [];
  const t = { now: 1_000_000 };
  const probe = makeProbe({
    tcp: async () => true,
    stat: async (p) => { if (p.includes('dead')) { deadStats++; return hang(); } return {}; },
    statMs: 30,
  });
  const h = createNasHealth({
    scopes: () => [
      SC('a', '\\\\dead\\s\\work', { share: '\\\\dead\\s', host: 'dead' }),
      SC('b', '\\\\ok\\s\\work', { share: '\\\\ok\\s', host: 'ok' }),
    ],
    probe, now: () => t.now, notify: (n) => notes.push(n), intervalMs: 0, warn: () => {},
  });
  const blocked = await h.downFor('\\\\dead\\s\\work\\x');
  assert.equal(blocked.length, 1, '同共享挂死复探必须仍是 down，不能被判成 unknown');
  assert.equal(h.stateOf('a').state, 'down');
  assert.equal(h.stateOf('a').fails, 2);
  assert.equal(notes.length, 1);
  assert.equal(deadStats, 1, '同一个挂死共享在首个 stat 未返回前不得发出第二个 stat 抢占全局名额');
  // 缓存过期后再探仍是 down，且健康的共享 b 仍有全局名额能正常返回 ok
  t.now += 15_000;
  assert.equal((await h.check('a')).state, 'down');
  assert.equal(deadStats, 1);
  assert.equal((await h.check('b')).state, 'ok', '挂死共享不能把全局名额吃光连累别的健康共享');
});

test('已知 down 不会被后续的 unknown（限流器忙 / 探测出错）覆盖掉', async () => {
  const { h, t, results } = build();
  results.a = 'down';
  await h.tick();
  t.now += 15_000;
  await h.tick();
  assert.equal(h.stateOf('a').state, 'down');
  assert.equal(h.stateOf('a').fails, 2);
  results.a = 'unknown';
  t.now += 15_000;
  await h.tick();
  assert.equal(h.stateOf('a').state, 'down', '已知不通不能被 unknown 抹成不知道');
  assert.equal(h.stateOf('a').fails, 2);
  assert.equal(h.snapshot().down.length, 1);
  assert.equal((await h.downFor('\\\\nas\\s\\work\\x')).length, 1, '缓存里确认不通的继续拦');
  results.a = 'ok';
  await h.tick();
  assert.equal(h.stateOf('a').state, 'ok', '真正探通了才会恢复');
});

test('downFor 总耗时硬上限：探测卡住超过预算时按已有缓存兜底（确认不通才拦，没证据放行）', async () => {
  const hang = () => new Promise(() => {});
  const fresh = createNasHealth({
    scopes: () => [SC('a', '\\\\nas\\s\\work')],
    probe: hang, intervalMs: 0, warn: () => {}, downBudgetMs: 40,
  });
  const t0 = Date.now();
  assert.deepEqual(await fresh.downFor('\\\\nas\\s\\work\\x'), [], '没有缓存证据时超时不拦');
  assert.ok(Date.now() - t0 < 500, '必须在预算内返回');

  let mode = 'down';
  const t = { now: 1_000_000 };
  const cached = createNasHealth({
    scopes: () => [SC('a', '\\\\nas\\s\\work'), SC('b', '\\\\nas\\s\\work\\sub')],
    probe: (s) => (mode === 'hang' || s.id === 'b' ? hang() : Promise.resolve(mode)),
    now: () => t.now, intervalMs: 0, warn: () => {}, downBudgetMs: 40,
  });
  await cached.check('a', { force: true });
  await cached.check('a', { force: true });
  assert.equal(cached.stateOf('a').fails, 2);
  // 探测间隔 15s 内（大于 ttlDownMs=10s 触发复探且复探挂死，小于 cachedDownTtlMs=20s）：消除 10s–15s 空窗，cachedDownFor 仍命中
  mode = 'hang';
  t.now += 15_000;
  assert.equal(cached.cachedDownFor('\\\\nas\\s\\work\\sub\\x').length, 1, '探测周期 15s 内不能出现空窗');
  const t1 = Date.now();
  const blocked = await cached.downFor('\\\\nas\\s\\work\\sub\\x');
  assert.equal(blocked.length, 1, 'cachedDownTtlMs 内已有确认不通的记录：复探挂死超时按缓存继续拦');
  assert.ok(Date.now() - t1 < 500, '同样必须在预算内返回');
  // 超过 cachedDownTtlMs（20s）：cachedDownFor 不再用过期 down，新探测挂死超时也不拿陈旧缓存拦
  t.now += 6_000;
  assert.equal(cached.cachedDownFor('\\\\nas\\s\\work\\x').length, 0, '超过 cachedDownTtlMs 的过期 down 不能再用');
  assert.equal((await cached.downFor('\\\\nas\\s\\work\\x')).length, 0, '缓存过期且新探测挂死时超时不拿陈旧缓存拦');
});
