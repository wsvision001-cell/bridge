'use strict';

// 路径对照 agent 与自动挂载的接线（设计稿 §4.4、§8）：自动挂载本身用假的，真实现的测试在 mac-automount.test.cjs

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { createAgent } = require('./mac-mapping-agent.cjs');

const TOKEN = 'TokenABCDEF0123456789xyz';
const BASE = 'https://s.invalid/d/' + TOKEN;
const REPORT_BODY = { v: 1, client: { version: '1.2.3' }, host: { names: ['m'], addrs: [] }, fileSharing: { on: null }, shares: [], mounts: [], errors: [] };
const AM_STATUS = { planRev: '3f9c2a1b7d004e11', credRev: 'Hk2m9QxTzv0aB1cD', items: [{ id: 'm-7d1e09aa', state: 'ok', mountPoint: '/Volumes/alice-7k3m', how: 'mounted', at: '2026-01-01T00:00:00Z' }] };
const CRED_PW = 'p a"s\\s中文-SECRET';
const REV = 'Hk2m9QxTzv0aB1cD';

const HANG = Symbol('hang');
const OK = { status: 200, body: { v: 1, ok: true, nextReportSec: 1800 } };
const LONGPOLL = { delay: 25_000, status: 200, body: { v: 1, tasks: [] } };
const tasksOf = (...tasks) => ({ status: 200, body: { v: 1, tasks } });

const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };

function makeClock() {
  let now = 1_000_000;
  let seq = 0;
  const timers = [];
  return {
    now: () => now,
    setTimeout(fn, ms) { const t = { fn, at: now + ms, id: ++seq, cleared: false, fired: false, unref() {} }; timers.push(t); return t; },
    clearTimeout(t) { if (t) t.cleared = true; },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        await flush();
        const due = timers.filter((t) => !t.cleared && !t.fired && t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!due) break;
        due.fired = true;
        now = Math.max(now, due.at);
        due.fn();
      }
      now = end;
      await flush();
    },
  };
}

const script = (list) => { let i = 0; return () => list[Math.min(i++, list.length - 1)]; };

// 假的自动挂载：记录调用；role / status 可调
function fakeAutomount({ role = '', status = AM_STATUS, sync = null } = {}) {
  const calls = [];
  const am = { calls, role: () => role, status: () => status };
  for (const name of ['start', 'stop', 'sync', 'onWake', 'onNetwork', 'onVolumes', 'revoke']) {
    am[name] = (...args) => { calls.push([name, ...args]); return name === 'sync' && sync ? sync() : Promise.resolve(); };
  }
  return am;
}

function makeEnv(opts = {}) {
  const clock = makeClock();
  const calls = [];
  const logs = [];
  const state = { base: opts.base ?? BASE, mode: opts.mode ?? 'observe' };
  const handlers = {
    tasks: script(opts.tasks || [LONGPOLL]),
    report: script(opts.report || [OK]),
    probe: script([{ status: 200, body: { v: 1, ok: true } }]),
    mounts: script(opts.mounts || [{ status: 200, body: { v: 1, changed: false, rev: 'x' } }]),
    credential: script(opts.credential || [{ status: 404, body: { v: 1, code: 'no-credential' } }]),
  };
  const power = new EventEmitter();
  const osFake = { ifaces: { en0: [{ address: '192.0.2.20', internal: false, family: 'IPv4' }] }, networkInterfaces() { return this.ifaces; } };
  const am = opts.am || fakeAutomount({ role: opts.role, status: opts.status });
  const env = { clock, calls, logs, state, power, osFake, am, deps: null, collectCalls: 0, watchCb: null };
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    const kind = /\/client\/mac\/(tasks|report|probe|mounts|credential)/.exec(url)[1];
    calls.push({ t: clock.now(), kind, url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    const r = (opts.respond && opts.respond(kind, init)) || handlers[kind]();
    let timer = null;
    const onAbort = () => { clock.clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); };
    if (init.signal.aborted) { onAbort(); return; }
    init.signal.addEventListener('abort', onAbort, { once: true });
    if (r === HANG) return;
    if (r.throw) { reject(r.throw); return; }
    const answer = () => resolve({ status: r.status, ok: r.status < 300, json: async () => r.body });
    if (r.delay) timer = clock.setTimeout(answer, r.delay); else answer();
  });
  env.agent = createAgent({
    base: () => state.base, mode: () => state.mode, version: () => '1.2.3', fetchImpl,
    collect: async () => { env.collectCalls++; return REPORT_BODY; },
    watch: (dir, cb) => { env.watchCb = cb; return { close() {} }; },
    log: (m) => logs.push(m), platform: 'darwin', timers: clock, powerMonitor: power, os: osFake,
    ...(opts.useFactory ? { stateDir: '/tmp/x', createAutomount: (deps) => { env.deps = deps; return am; } } : { automount: am }),
  });
  env.of = (kind) => calls.filter((c) => c.kind === kind);
  env.amCalls = (name) => am.calls.filter((c) => c[0] === name);
  return env;
}

// ---- 事件接线 ----

test('start 调 automount.start，stop 调 stop 并摘掉电源事件监听', async () => {
  const env = makeEnv();
  env.agent.start();
  await env.clock.advance(0);
  assert.equal(env.amCalls('start').length, 1);
  assert.equal(env.power.listenerCount('resume'), 1);
  assert.equal(env.power.listenerCount('unlock-screen'), 1);
  env.agent.stop();
  assert.equal(env.amCalls('stop').length, 1);
  assert.equal(env.power.listenerCount('resume'), 0);
  assert.equal(env.power.listenerCount('unlock-screen'), 0);
});

test('睡眠唤醒 / 解锁屏幕调 onWake', async () => {
  const env = makeEnv();
  env.agent.start();
  env.power.emit('resume');
  env.power.emit('unlock-screen');
  assert.equal(env.amCalls('onWake').length, 2);
  env.agent.stop();
});

test('每 20 秒看一次网络指纹，变了才调 onNetwork；回环 / 内部网卡的变化不算；停下后不再轮询', async () => {
  const env = makeEnv();
  env.agent.start();
  await env.clock.advance(61_000);
  assert.equal(env.amCalls('onNetwork').length, 0);
  env.osFake.ifaces = { en0: [{ address: '198.51.100.7', internal: false, family: 'IPv4' }] };
  await env.clock.advance(20_000);
  assert.equal(env.amCalls('onNetwork').length, 1);
  await env.clock.advance(60_000);
  assert.equal(env.amCalls('onNetwork').length, 1);
  env.osFake.ifaces = { ...env.osFake.ifaces, lo0: [{ address: '127.0.0.1', internal: true, family: 'IPv4' }] };
  await env.clock.advance(40_000);
  assert.equal(env.amCalls('onNetwork').length, 1);
  env.agent.stop();
  const n = env.am.calls.length;
  env.osFake.ifaces = {};
  await env.clock.advance(60_000);
  assert.equal(env.am.calls.length, n);
});

test('/Volumes 变化防抖 3 秒后调 onVolumes，同时照旧上报', async () => {
  const env = makeEnv();
  env.agent.start();
  await env.clock.advance(1000);
  env.watchCb();
  await env.clock.advance(2900);
  assert.equal(env.amCalls('onVolumes').length, 0);
  await env.clock.advance(200);
  assert.equal(env.amCalls('onVolumes').length, 1);
  assert.equal(env.of('report').length, 1);
  env.agent.stop();
});

test('任务 mounts 调 sync(task)，不等它做完，长轮询接着走', async () => {
  const env = makeEnv({ am: fakeAutomount({ sync: () => new Promise(() => {}) }), tasks: [tasksOf({ type: 'mounts', reason: 'plan-changed' }), LONGPOLL] });
  env.agent.start();
  await env.clock.advance(1000);
  assert.ok(env.am.calls.some((c) => c[0] === 'sync' && c[1] === 'task'));
  assert.equal(env.of('tasks').length, 2);
  env.agent.stop();
});

test('没有 automount 时 mounts 任务和别的不认识的任务一样被忽略', async () => {
  const clock = makeClock();
  let tasksCalls = 0;
  const agent = createAgent({
    base: () => BASE, platform: 'darwin', timers: clock, collect: async () => REPORT_BODY, watch: () => ({ close() {} }),
    fetchImpl: async (url) => {
      const kind = /\/client\/mac\/(\w+)/.exec(url)[1];
      if (kind === 'tasks') {
        if (++tasksCalls > 1) return new Promise(() => {});
        return { status: 200, json: async () => ({ v: 1, tasks: [{ type: 'mounts', reason: 'admin' }] }) };
      }
      return { status: 200, json: async () => ({ v: 1, ok: true }) };
    },
  });
  agent.start();
  await clock.advance(1000);
  assert.equal(tasksCalls, 2, '忽略这个任务后继续轮询');
  agent.stop();
});

test('onChange（挂载状态有变化）马上上报', async () => {
  const env = makeEnv({ useFactory: true });
  env.agent.start();
  await env.clock.advance(1000);
  assert.equal(env.of('report').length, 0);
  env.deps.onChange();
  await env.clock.advance(100);
  assert.equal(env.of('report').length, 1);
  env.agent.stop();
});

// ---- 上报的形态 ----

test('成员角色只发最小上报：不采集挂载与共享，只有 v / role / client / automount / errors', async () => {
  const env = makeEnv({ role: 'member' });
  env.agent.start();
  await env.clock.advance(21_000);
  assert.equal(env.collectCalls, 0);
  assert.deepEqual(env.of('report')[0].body, { v: 1, role: 'member', client: { version: '1.2.3' }, automount: AM_STATUS, errors: [] });
  env.agent.stop();
});

test('管理员角色发完整上报并带 automount；没有清单（老服务端）时和以前一模一样', async () => {
  const env = makeEnv({ role: 'admin' });
  env.agent.start();
  await env.clock.advance(21_000);
  assert.deepEqual(env.of('report')[0].body, { ...REPORT_BODY, role: 'admin', automount: AM_STATUS });
  env.agent.stop();
  const old = makeEnv({ role: '', status: null });
  old.agent.start();
  await old.clock.advance(21_000);
  assert.deepEqual(old.of('report')[0].body, REPORT_BODY);
  old.agent.stop();
});

// ---- 401 ----

test('401 的 reason 为 account / revoked 调 revoke，signed-out / unknown / 缺省不调；都停下', async () => {
  for (const [reason, revoked] of [['account', true], ['revoked', true], ['signed-out', false], ['unknown', false], [undefined, false]]) {
    const env = makeEnv({ tasks: [{ status: 401, body: { v: 1, reason } }] });
    env.agent.start();
    await env.clock.advance(1000);
    assert.equal(env.amCalls('revoke').length > 0, revoked, String(reason));
    const before = env.of('tasks').length;
    await env.clock.advance(10 * 60_000);
    assert.equal(env.of('tasks').length, before);
    env.agent.stop();
  }
});

// ---- 对外的 revoke（解绑设备 / 换服务器 / 换账号时入口调用） ----

test('revoke()：转给自动挂载清理；基址已换（换服务器 / 换账号）就接着去新服务器取清单，没换就不多做', async () => {
  const env = makeEnv();
  env.agent.start();
  await env.clock.advance(100);
  const syncs = env.amCalls('sync').length;
  await env.agent.revoke();
  assert.equal(env.amCalls('revoke').length, 1);
  assert.equal(env.amCalls('sync').length, syncs, '基址没变：不触发新一轮');
  env.state.base = 'https://other.invalid/d/Token2ABCDEF0123456789xyz';
  await env.agent.revoke();
  assert.equal(env.amCalls('revoke').length, 2);
  assert.ok(env.am.calls.slice(-1)[0][0] === 'sync' && env.am.calls.slice(-1)[0][1] === 'start', '清理完才去新服务器取清单');
  env.agent.stop();
});

test('revoke()：没有自动挂载（没给 stateDir 也没注入）/ 已 stop 时不抛错、不请求；win32 的空操作 agent 也有 revoke', async () => {
  const bare = createAgent({ base: () => BASE, platform: 'darwin', fetchImpl: async () => { throw new Error('no'); }, collect: async () => REPORT_BODY, watch: () => ({ close() {} }), timers: makeClock() });
  assert.deepEqual(await bare.revoke(), {});
  const win = createAgent({ base: () => BASE, platform: 'win32' });
  assert.deepEqual(await win.revoke(), {});
  const env = makeEnv();
  await env.agent.revoke();
  assert.equal(env.amCalls('revoke').length, 1);
  assert.equal(env.amCalls('sync').length, 0);
});

// ---- fetchPlan / enabled ----

test('fetchPlan：GET mounts?v=1&have=…；404 不会让上报和长轮询睡下去', async () => {
  const env = makeEnv({ useFactory: true, mounts: [{ status: 404, body: { v: 1, code: 'unknown' } }] });
  env.agent.start();
  await env.clock.advance(100);
  const r = await env.deps.fetchPlan('abc123');
  assert.deepEqual([r.ok, r.status], [false, 404]);
  assert.match(env.of('mounts')[0].url, /\/client\/mac\/mounts\?v=1&have=abc123$/);
  assert.equal(env.of('mounts')[0].method, 'GET');
  await env.clock.advance(21_000);
  assert.equal(env.of('report').length, 1);
  assert.ok(env.of('tasks').length >= 1);
  env.agent.stop();
});

test('fetchPlan：成功回 body；429 带 retryAfterSec；连不上回 ok:false，不让别的接口退避', async () => {
  const plan = { v: 1, changed: true, rev: '3f9c2a1b7d004e11', items: [] };
  const env = makeEnv({ useFactory: true, mounts: [{ status: 200, body: plan }, { status: 429, body: { v: 1, code: 'rate-limited', retryAfterSec: 40 } }, { throw: new Error('ECONNREFUSED') }] });
  env.agent.start();
  await env.clock.advance(100);
  assert.deepEqual(await env.deps.fetchPlan(''), { ok: true, body: plan });
  const limited = await env.deps.fetchPlan('x');
  assert.equal(limited.ok, false);
  assert.equal(limited.retryAfterSec, 40);
  assert.equal((await env.deps.fetchPlan('x')).ok, false);
  await env.clock.advance(21_000);
  assert.equal(env.of('report').length, 1);
  env.agent.stop();
});

test('enabled()：档位关闭 / 没配对 / 401 之后为 false', async () => {
  const env = makeEnv({ useFactory: true });
  env.agent.start();
  await env.clock.advance(100);
  assert.equal(env.deps.enabled(), true);
  env.state.mode = 'off';
  assert.equal(env.deps.enabled(), false);
  env.state.mode = 'observe';
  env.state.base = '';
  assert.equal(env.deps.enabled(), false);
  env.agent.stop();
  const halted = makeEnv({ useFactory: true, tasks: [{ status: 401, body: { v: 1, reason: 'signed-out' } }] });
  halted.agent.start();
  await halted.clock.advance(1000);
  assert.equal(halted.deps.enabled(), false);
  halted.agent.stop();
});

test('档位从关闭变回来时，通知 automount 重新开始', async () => {
  const env = makeEnv({ mode: 'off' });
  env.agent.start();
  await env.clock.advance(61_000);
  assert.equal(env.amCalls('sync').length, 0);
  env.state.mode = 'observe';
  await env.clock.advance(61_000);
  assert.ok(env.am.calls.some((c) => c[0] === 'sync' && c[1] === 'start'));
  env.agent.stop();
});

// ---- 凭据接口 ----

// 服务端一侧的参考实现（设计稿 §8.4），只给这些测试对照用
function sealFor(clientPubX, rev, plain) {
  const server = crypto.generateKeyPairSync('x25519');
  const theirs = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: clientPubX }, format: 'jwk' });
  const shared = crypto.diffieHellman({ privateKey: server.privateKey, publicKey: theirs });
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = Buffer.from(crypto.hkdfSync('sha256', shared, salt, 'bridge-mac-credential/v1/' + rev, 32));
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(rev));
  const data = Buffer.concat([cipher.update(JSON.stringify(plain), 'utf8'), cipher.final()]);
  return { v: 1, rev, alg: 'x25519-hkdf-sha256-aes256gcm', pub: server.publicKey.export({ format: 'jwk' }).x, salt: salt.toString('base64url'), iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'), data: data.toString('base64url') };
}

test('fetchCred：POST {v,rev,pub}，响应解密成凭据，日志里没有密码', async () => {
  const sent = [];
  const env = makeEnv({
    useFactory: true,
    respond: (kind, init) => {
      if (kind !== 'credential') return null;
      const body = JSON.parse(init.body);
      sent.push(body);
      return { status: 200, body: sealFor(body.pub, body.rev, { user: 'bridge-member', password: CRED_PW, domain: '' }) };
    },
  });
  env.agent.start();
  await env.clock.advance(100);
  const r = await env.deps.fetchCred(REV);
  assert.deepEqual(r, { ok: true, cred: { user: 'bridge-member', password: CRED_PW, domain: '' } });
  assert.equal(env.of('credential')[0].method, 'POST');
  assert.match(env.of('credential')[0].url, /\/client\/mac\/credential$/);
  assert.deepEqual(Object.keys(sent[0]).sort(), ['pub', 'rev', 'v']);
  assert.equal(sent[0].pub.length, 43);
  assert.ok(!env.logs.join('\n').includes('SECRET'));
  env.agent.stop();
});

test('fetchCred 的各种失败带 status / code / retryAfterSec，不触发全局暂停；响应不可用回 bad-response', async () => {
  const env = makeEnv({
    useFactory: true,
    credential: [
      { status: 403, body: { v: 1, code: 'not-member-device' } },
      { status: 409, body: { v: 1, code: 'stale-rev', rev: 'zzzzzzzz' } },
      { status: 429, body: { v: 1, code: 'rate-limited', retryAfterSec: 90 } },
      { status: 200, body: { v: 1, rev: REV, alg: 'x25519-hkdf-sha256-aes256gcm', pub: 'short', salt: 'a', iv: 'a', tag: 'a', data: 'a' } },
      { throw: new Error('ECONNRESET') },
    ],
  });
  env.agent.start();
  await env.clock.advance(100);
  assert.deepEqual(await env.deps.fetchCred(REV), { ok: false, status: 403, code: 'not-member-device' });
  assert.deepEqual(await env.deps.fetchCred(REV), { ok: false, status: 409, code: 'stale-rev' });
  assert.deepEqual(await env.deps.fetchCred(REV), { ok: false, status: 429, code: 'rate-limited', retryAfterSec: 90 });
  assert.deepEqual(await env.deps.fetchCred(REV), { ok: false, code: 'bad-response' });
  assert.equal((await env.deps.fetchCred(REV)).ok, false);
  await env.clock.advance(21_000);
  assert.equal(env.of('report').length, 1);
  env.agent.stop();
});

// ---- 建不建 automount ----

test('没给 stateDir 也没注入 automount 就不建（原有行为不变）；win32 不建；darwin 有 stateDir 才建', () => {
  const clock = makeClock();
  let built = 0;
  const make = (platform, extra) => createAgent({
    base: () => BASE, fetchImpl: () => new Promise(() => {}), platform, timers: clock, watch: () => ({ close() {} }), collect: async () => REPORT_BODY, createAutomount: () => { built++; return fakeAutomount(); }, ...extra,
  });
  const run = (platform, extra) => { const a = make(platform, extra); a.start(); a.stop(); };
  run('darwin', {});
  assert.equal(built, 0);
  run('win32', { stateDir: '/tmp/x' });
  assert.equal(built, 0);
  run('darwin', { stateDir: '/tmp/x' });
  assert.equal(built, 1);
});

test('notify 原样交给 automount（弹系统通知的事由入口那一层的薄函数做）；没给就是 null', () => {
  const clock = makeClock();
  const seen = [];
  const make = (extra) => createAgent({
    base: () => BASE, fetchImpl: () => new Promise(() => {}), platform: 'darwin', timers: clock, watch: () => ({ close() {} }), collect: async () => REPORT_BODY,
    stateDir: '/tmp/x', createAutomount: (deps) => { seen.push(deps); return fakeAutomount(); }, ...extra,
  });
  const notify = () => {};
  const a = make({ notify }); a.start(); a.stop();
  const b = make({}); b.start(); b.stop();
  assert.equal(seen[0].notify, notify);
  assert.equal(seen[1].notify, null);
});

test('revoke() 进行中即使基址已换、/Volumes 触发或轮询醒来，也不在清理完成前触发新的 sync 或 onVolumes', async () => {
  let releaseRevoke;
  const gate = new Promise((r) => { releaseRevoke = r; });
  const am = fakeAutomount();
  const origRevoke = am.revoke;
  am.revoke = async () => {
    am.calls.push(['revoke:start']);
    await gate;
    am.calls.push(['revoke:end']);
    return origRevoke();
  };
  const env = makeEnv({ am });
  env.agent.start();
  await env.clock.advance(100);
  env.am.calls.length = 0;

  // 换服务器/账号：基址立刻变了，同时调 revoke()
  env.state.base = 'https://other.invalid/d/Token2ABCDEF0123456789xyz';
  const revP = env.agent.revoke();
  await flush();
  // revoke 还没做完时，/Volumes 触发、时间推进到轮询与防抖都到点
  env.watchCb();
  await env.clock.advance(30_000);
  assert.equal(env.amCalls('sync').length, 0, 'revoke 完成前绝不能调 sync');
  assert.equal(env.amCalls('onVolumes').length, 0, 'revoke 完成前绝不能调 onVolumes');

  releaseRevoke();
  await revP;
  await env.clock.advance(0);
  const seq = env.am.calls.map((c) => c[0]);
  assert.ok(seq.indexOf('revoke:end') >= 0);
  assert.ok(seq.indexOf('sync') > seq.indexOf('revoke:end'), 'revoke 完成后才按新基址触发 sync(start)');
  env.agent.stop();
});

test('同服务器换账号 revoke()：abort 在途请求不留退避，清理完立刻恢复轮询；但不清除服务端 429 限频的 blockedUntil', async () => {
  const env = makeEnv({ tasks: [LONGPOLL, LONGPOLL] });
  env.agent.start();
  await env.clock.advance(100);
  assert.equal(env.of('tasks').length, 1, '已有在途长轮询');
  // 同一服务器基址不变，调用 revoke() 会 abort 在途 tasks 请求
  await env.agent.revoke();
  await env.clock.advance(500);
  assert.equal(env.of('tasks').length, 2, 'abort 引起的退避必须被清零，revoke 完成后立刻恢复轮询而非等 5 秒退避');
  env.agent.stop();

  // 服务端先回 429（60 秒限频），期间同服务器 revoke() 不得清除 429 带来的 blockedUntil
  const rl = makeEnv({ tasks: [{ status: 429, body: { v: 1, retryAfterSec: 60 } }, LONGPOLL] });
  rl.agent.start();
  await rl.clock.advance(100);
  assert.equal(rl.of('tasks').length, 1);
  await rl.agent.revoke();
  await rl.clock.advance(10_000);
  assert.equal(rl.of('tasks').length, 1, 'revoke 不得清掉服务端 429 限频的 blockedUntil');
  await rl.clock.advance(55_000);
  assert.equal(rl.of('tasks').length, 2, '限频到期后才恢复轮询');
  rl.agent.stop();

  // 旧账号累积 5xx 退避后同服务器换账号 revoke()：重置旧账号 backoffs/fastEmpty 并立即恢复轮询
  const bo = makeEnv({ tasks: [{ status: 503 }, { status: 503 }, { status: 503 }, LONGPOLL] });
  bo.agent.start();
  await bo.clock.advance(5100);   // 第 1 次 503 → 退避 5s，第 2 次 503 → 退避 10s
  assert.equal(bo.of('tasks').length, 2);
  await bo.agent.revoke();        // 清掉旧账号退避（不是 429）
  await bo.clock.advance(500);
  assert.equal(bo.of('tasks').length, 3, 'revoke 清掉旧账号 5xx 退避并立刻恢复');
  // 第 3 次又 503 时退避应从 5s 重头算（不是 20s）
  await bo.clock.advance(5500);
  assert.equal(bo.of('tasks').length, 4, '旧账号退避阶梯已重置回 5s');
  bo.agent.stop();
});

test('mounts 任务带 retryAuth:true 时透传给 automount.sync', async () => {
  const env = makeEnv({ tasks: [{ status: 200, body: { v: 1, tasks: [{ type: 'mounts', reason: 'admin', retryAuth: true }] } }, LONGPOLL] });
  env.agent.start();
  await env.clock.advance(100);
  const syncCall = env.am.calls.find((c) => c[0] === 'sync' && c[1] === 'task');
  assert.ok(syncCall, '收到 mounts 任务调用 sync(task)');
  assert.deepEqual(syncCall[2], { retryAuth: true });
  env.agent.stop();
});
