'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAgent } = require('./mac-mapping-agent.cjs');

const TOKEN = 'TokenABCDEF0123456789xyz';
const BASE = 'https://s.invalid/d/' + TOKEN;
const BASE2 = 'https://s2.invalid/d/OtherToken9876543210abcd';
const ID = 'AbCdEfGhIjKlMnOpQrStUv';
const PROBE_TASK = { type: 'probe', id: ID, dir: '/Volumes/P/x', expiresAt: '2999-01-01T00:00:00.000Z' };
const REPORT_BODY = { v: 1, client: { version: '1.2.3' }, host: { names: ['m'], addrs: [] }, fileSharing: { on: null }, shares: [], mounts: [], errors: [] };
const PROBE_RESULT = { v: 1, id: ID, ok: true, read: 'r'.repeat(32), nonce: 'n'.repeat(32) };

const HANG = Symbol('hang');
const OK = { status: 200, body: { v: 1, ok: true, nextReportSec: 1800 } };
// 真实的长轮询：服务端挂满 25 秒后回空列表
const LONGPOLL = { delay: 25_000, status: 200, body: { v: 1, tasks: [] } };
const EMPTY = { status: 200, body: { v: 1, tasks: [] } };
const tasksOf = (...tasks) => ({ status: 200, body: { v: 1, tasks } });

const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };

// 手动推进的假时钟：advance(ms) 按时间顺序触发到期的定时器，每触发一个就让微任务跑完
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

// 每个接口一份脚本：第 n 次调用回第 n 项，用完以后一直回最后一项
const script = (list) => { let i = 0; return () => list[Math.min(i++, list.length - 1)]; };

function makeEnv(opts = {}) {
  const clock = makeClock();
  const calls = [];
  const logs = [];
  const state = { base: opts.base ?? BASE, mode: opts.mode ?? 'observe' };
  const handlers = {
    tasks: script(opts.tasks || [LONGPOLL]),
    report: script(opts.report || [OK]),
    probe: script(opts.probe || [{ status: 200, body: { v: 1, ok: true } }]),
  };
  const env = { clock, calls, logs, state, watchClosed: false, watchCb: null, watchCalls: 0 };
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    const kind = /\/client\/mac\/(tasks|report|probe)/.exec(url)[1];
    calls.push({ t: clock.now(), kind, url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    const r = handlers[kind]();
    let timer = null;
    const onAbort = () => { clock.clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); };
    if (init.signal.aborted) { onAbort(); return; }
    init.signal.addEventListener('abort', onAbort, { once: true });
    if (r === HANG) return;
    if (r.throw) { reject(r.throw); return; }
    const answer = () => resolve({ status: r.status, ok: r.status < 300, json: async () => { if ('text' in r) throw new SyntaxError('not json'); return r.body; } });
    if (r.delay) timer = clock.setTimeout(answer, r.delay); else answer();
  });
  env.agent = createAgent({
    base: () => state.base,
    mode: () => state.mode,
    version: () => '1.2.3',
    fetchImpl,
    collect: opts.collect || (async () => REPORT_BODY),
    probe: opts.probe_fn || (async (task) => ({ ...PROBE_RESULT, id: task.id })),
    watch: (dir, cb) => { env.watchCalls++; env.watchDir = dir; env.watchCb = cb; return { close() { env.watchClosed = true; } }; },
    log: (m) => logs.push(m),
    platform: opts.platform || 'darwin',
    timers: clock,
  });
  env.of = (kind) => calls.filter((c) => c.kind === kind);
  return env;
}

// ---- 启动与上报 ----

test('启动后 20 秒报一次，同时挂上长轮询（wait=25）', async () => {
  const env = makeEnv();
  env.agent.start();
  await env.clock.advance(19_000);
  assert.equal(env.of('report').length, 0);
  assert.equal(env.of('tasks').length, 1);
  assert.match(env.of('tasks')[0].url, /\/client\/mac\/tasks\?wait=25&v=1$/);
  assert.equal(env.of('tasks')[0].method, 'GET');
  await env.clock.advance(1_000);
  assert.equal(env.of('report').length, 1);
  assert.equal(env.of('report')[0].method, 'POST');
  assert.deepEqual(env.of('report')[0].body, REPORT_BODY);
  assert.ok(env.of('report')[0].url.startsWith(BASE + '/'));
  env.agent.stop();
});

test('nextReportSec 限制在 300–7200 秒之间，不给默认 30 分钟', async () => {
  for (const [sec, expectMs] of [[10, 300_000], [99999, 7_200_000], [900, 900_000], [undefined, 1_800_000]]) {
    const env = makeEnv({ report: [{ status: 200, body: { v: 1, ok: true, nextReportSec: sec } }] });
    env.agent.start();
    await env.clock.advance(20_000);
    assert.equal(env.of('report').length, 1, `${sec}：首报`);
    await env.clock.advance(expectMs - 1_000);
    assert.equal(env.of('report').length, 1, `${sec}：没到点不报`);
    await env.clock.advance(2_000);
    assert.equal(env.of('report').length, 2, `${sec}：到点就报`);
    env.agent.stop();
  }
});

test('reportNow：马上报一次；没启动时什么都不做', async () => {
  const env = makeEnv();
  assert.equal((await env.agent.reportNow()).skipped, true);
  env.agent.start();
  await env.clock.advance(1_000);
  const r = await env.agent.reportNow();
  assert.equal(r.ok, true);
  assert.equal(env.of('report').length, 1);
  env.agent.stop();
});

// ---- 任务 ----

test('tasks 回 report：马上上报，然后接着轮询', async () => {
  const env = makeEnv({ tasks: [tasksOf({ type: 'report', reason: 'admin' }), LONGPOLL] });
  env.agent.start();
  await env.clock.advance(1_000);
  assert.equal(env.of('report').length, 1, '没等到 20 秒就报了');
  assert.equal(env.of('tasks').length, 2);
  await env.clock.advance(25_000);
  assert.equal(env.of('report').length, 1, '这一报已经把 20 秒那次的定时顶掉了');
  env.agent.stop();
});

test('tasks 回 probe：跑探测、把结果 POST 回去，然后接着轮询', async () => {
  const seen = [];
  const env = makeEnv({
    tasks: [tasksOf(PROBE_TASK), LONGPOLL],
    probe_fn: async (task) => { seen.push(task); return PROBE_RESULT; },
  });
  env.agent.start();
  await env.clock.advance(1_000);
  assert.deepEqual(seen, [PROBE_TASK]);
  assert.equal(env.of('probe').length, 1);
  assert.equal(env.of('probe')[0].method, 'POST');
  assert.deepEqual(env.of('probe')[0].body, PROBE_RESULT);
  assert.equal(env.of('tasks').length, 2);
  env.agent.stop();
});

test('探测抛错或结果 id 不合法：不回传，轮询照常', async () => {
  const bad = makeEnv({ tasks: [tasksOf(PROBE_TASK), LONGPOLL], probe_fn: async () => { throw new Error('boom'); } });
  bad.agent.start();
  await bad.clock.advance(1_000);
  assert.equal(bad.of('probe').length, 0);
  assert.equal(bad.of('tasks').length, 2);
  bad.agent.stop();
  const noId = makeEnv({ tasks: [tasksOf({ ...PROBE_TASK, id: 'x' }), LONGPOLL], probe_fn: async (t) => ({ v: 1, id: t.id, ok: false, code: 'bad-task', read: null }) });
  noId.agent.start();
  await noId.clock.advance(1_000);
  assert.equal(noId.of('probe').length, 0);
  noId.agent.stop();
});

test('回实测结果时服务端说 unknown-probe（404）是正常回复，不会让整个模块睡 30 分钟', async () => {
  const env = makeEnv({
    tasks: [tasksOf(PROBE_TASK), LONGPOLL],
    probe: [{ status: 404, body: { v: 1, code: 'unknown-probe' } }],
  });
  env.agent.start();
  await env.clock.advance(10 * 60_000);
  assert.equal(env.of('probe').length, 1);
  assert.ok(env.of('tasks').length >= 20, '轮询没有停');
  env.agent.stop();
});

test('空列表马上重连；一次最多处理 8 条任务，不认识的类型忽略', async () => {
  const env = makeEnv({ tasks: [EMPTY, EMPTY, EMPTY, LONGPOLL] });
  env.agent.start();
  await env.clock.advance(0);
  assert.equal(env.of('tasks').length, 4);
  env.agent.stop();

  const many = makeEnv({ tasks: [tasksOf(...Array.from({ length: 12 }, () => ({ type: 'report', reason: 'admin' })), { type: 'weird' }), LONGPOLL] });
  many.agent.start();
  await many.clock.advance(1_000);
  assert.equal(many.of('report').length, 8);
  many.agent.stop();
});

test('对端一直秒回空列表（异常）时放慢，不空转', async () => {
  const env = makeEnv({ tasks: [EMPTY] });
  env.agent.start();
  await env.clock.advance(0);
  const burst = env.of('tasks').length;
  assert.ok(burst >= 5 && burst <= 8, `一口气 ${burst} 次`);
  await env.clock.advance(60_000);
  assert.ok(env.of('tasks').length <= burst + 13, '之后大约每 5 秒一次');
  env.agent.stop();
});

// ---- 状态码（设计稿 §8.1） ----

test('401：停下；基址变了再恢复，并重新报一次', async () => {
  const env = makeEnv({ tasks: [{ status: 401, body: { error: 'x', reason: 'revoked' } }, LONGPOLL] });
  env.agent.start();
  await env.clock.advance(10 * 60_000);
  assert.equal(env.of('tasks').length, 1);
  assert.equal(env.of('report').length, 0, '停下以后连上报也不发');
  env.state.base = BASE2;
  await env.clock.advance(61_000);
  assert.ok(env.of('tasks').length >= 2);
  assert.ok(env.of('tasks')[1].url.startsWith(BASE2));
  assert.equal(env.of('report').length, 1);
  assert.ok(env.of('report')[0].url.startsWith(BASE2));
  env.agent.stop();
});

test('403 not-host-device：睡 24 小时', async () => {
  const env = makeEnv({ tasks: [{ status: 403, body: { v: 1, code: 'not-host-device', error: 'x' } }, LONGPOLL] });
  env.agent.start();
  await env.clock.advance(23 * 3600_000);
  assert.equal(env.of('tasks').length, 1);
  assert.equal(env.of('report').length, 0);
  await env.clock.advance(3600_000 + 120_000);
  assert.ok(env.of('tasks').length >= 2);
  env.agent.stop();
});

test('403 纯文本 / 404 / 410 / 501：睡 30 分钟', async () => {
  const cases = [
    { status: 403, text: 'forbidden' },
    { status: 404, body: { code: 'no-device-channel' } },
    { status: 410, body: { error: 'gone' } },
    { status: 501, body: { error: 'x' } },
  ];
  for (const c of cases) {
    const env = makeEnv({ tasks: [c, LONGPOLL] });
    env.agent.start();
    await env.clock.advance(29 * 60_000);
    assert.equal(env.of('tasks').length, 1, `${c.status}：29 分钟内不再请求`);
    await env.clock.advance(2 * 60_000 + 30_000);
    assert.ok(env.of('tasks').length >= 2, `${c.status}：30 分钟后恢复`);
    env.agent.stop();
  }
});

test('429：按 retryAfterSec 等，限制在 5–600 秒', async () => {
  for (const [given, waitMs] of [[40, 40_000], [1, 5_000], [9999, 600_000]]) {
    const env = makeEnv({ tasks: [{ status: 429, body: { v: 1, code: 'rate-limited', retryAfterSec: given } }, LONGPOLL] });
    env.agent.start();
    await env.clock.advance(waitMs - 1_000);
    assert.equal(env.of('tasks').length, 1, `${given}：没到点`);
    await env.clock.advance(2_000);
    assert.equal(env.of('tasks').length, 2, `${given}：到点重试`);
    env.agent.stop();
  }
});

test('503 与网络错误：5 秒起每次翻倍，封顶 5 分钟，成功后清零', async () => {
  for (const failing of [{ status: 503, body: { v: 1, code: 'busy', error: 'x' } }, { throw: new Error('ECONNRESET') }]) {
    const env = makeEnv({ tasks: [failing, failing, failing, failing, failing, failing, failing, failing, failing, failing, LONGPOLL] });
    env.agent.start();
    await env.clock.advance(1_800_000);
    const t = env.of('tasks').map((c) => c.t);
    const deltas = t.slice(1, 10).map((x, i) => (x - t[i]) / 1000);
    assert.deepEqual(deltas.slice(0, 8), [5, 10, 20, 40, 80, 160, 300, 300]);
    // 第 11 次成功了（LONGPOLL），之后又是正常长轮询：间隔回到 25 秒
    const late = t.slice(11);
    assert.ok(late.length >= 2);
    assert.equal((late[1] - late[0]) / 1000, 25);
    env.agent.stop();
  }
});

test('503 restarting 同样按退避处理', async () => {
  const env = makeEnv({ tasks: [{ status: 503, body: { v: 1, code: 'restarting' } }, LONGPOLL] });
  env.agent.start();
  await env.clock.advance(4_000);
  assert.equal(env.of('tasks').length, 1);
  await env.clock.advance(2_000);
  assert.equal(env.of('tasks').length, 2);
  env.agent.stop();
});

test('报告回 413：记日志，下一轮照常（到 nextReportSec 才再报），长轮询不受影响', async () => {
  const env = makeEnv({ report: [{ status: 413, body: { v: 1, code: 'too-large' } }, OK] });
  env.agent.start();
  await env.clock.advance(21_000);
  assert.equal(env.of('report').length, 1);
  assert.ok(env.logs.some((l) => l.includes('413')));
  await env.clock.advance(1_700_000);
  assert.equal(env.of('report').length, 1);
  await env.clock.advance(200_000);
  assert.equal(env.of('report').length, 2);
  assert.ok(env.of('tasks').length > 10);
  env.agent.stop();
});

// ---- 档位、配对、目录监视 ----

test('档位关闭时不发任何请求；改回以后一分钟内恢复并上报', async () => {
  const env = makeEnv({ mode: 'off' });
  env.agent.start();
  await env.clock.advance(5 * 60_000);
  assert.equal(env.calls.length, 0);
  env.state.mode = 'observe';
  await env.clock.advance(61_000);
  assert.ok(env.of('tasks').length >= 1);
  assert.equal(env.of('report').length, 1);
  env.state.mode = 'off';
  const before = env.calls.length;
  await env.clock.advance(3 * 3600_000);
  assert.ok(env.calls.length - before <= 2, '已经在飞的那条之外不再发');
  env.agent.stop();
});

test('还没配对（基址为空）不发请求；配上以后开始', async () => {
  const env = makeEnv({ base: '' });
  env.agent.start();
  await env.clock.advance(3 * 60_000);
  assert.equal(env.calls.length, 0);
  env.state.base = BASE;
  await env.clock.advance(61_000);
  assert.ok(env.of('tasks').length >= 1);
  await env.clock.advance(21_000);   // 发现配好以后 20 秒报第一次
  assert.equal(env.of('report').length, 1);
  env.agent.stop();
});

test('/Volumes 变化防抖 3 秒，连着变只报一次', async () => {
  const env = makeEnv();
  env.agent.start();
  assert.equal(env.watchDir, '/Volumes');
  await env.clock.advance(21_000);
  assert.equal(env.of('report').length, 1);
  env.watchCb();
  await env.clock.advance(1_000);
  env.watchCb();
  await env.clock.advance(1_000);
  env.watchCb();
  await env.clock.advance(2_900);
  assert.equal(env.of('report').length, 1, '防抖还没到');
  await env.clock.advance(200);
  assert.equal(env.of('report').length, 2);
  await env.clock.advance(60_000);
  assert.equal(env.of('report').length, 2);
  env.agent.stop();
});

test('监视 /Volumes 失败不影响其它功能', async () => {
  const env = makeEnv();
  const agent = createAgent({
    base: () => BASE, mode: () => 'observe', version: () => '1', fetchImpl: async () => ({ status: 200, json: async () => ({ tasks: [] }) }),
    collect: async () => REPORT_BODY, watch: () => { throw new Error('ENOENT'); }, log: (m) => env.logs.push(m), platform: 'darwin', timers: env.clock,
  });
  agent.start();
  await env.clock.advance(1_000);
  assert.ok(env.logs.some((l) => l.includes('/Volumes')));
  agent.stop();
});

// ---- 日志、停止、平台 ----

test('日志里没有设备令牌（报错文字里带着完整地址也一样）', async () => {
  const env = makeEnv({
    tasks: [{ throw: new Error(`fetch failed: ${BASE}/client/mac/tasks?wait=25 (token ${TOKEN})`) }, { status: 401, body: {} }],
    report: [{ throw: new Error(`bad ${BASE}/client/mac/report`) }],
  });
  env.agent.start();
  await env.clock.advance(60_000);
  env.agent.stop();
  assert.ok(env.logs.length >= 2);
  for (const line of env.logs) assert.ok(!line.includes(TOKEN), line);
});

test('stop 以后不再发请求，在飞的长轮询被中止，监视器关掉', async () => {
  const env = makeEnv();
  env.agent.start();
  await env.clock.advance(30_000);
  const n = env.calls.length;
  const logged = env.logs.length;
  env.agent.stop();
  await env.clock.advance(3 * 3600_000);
  assert.equal(env.calls.length, n);
  assert.equal(env.logs.length, logged, '停下时中止在飞的请求不算错误');
  assert.equal(env.watchClosed, true);
  env.agent.stop();   // 重复停不出错
});

test('stop 后可以重新 start', async () => {
  const env = makeEnv();
  env.agent.start();
  await env.clock.advance(1_000);
  env.agent.stop();
  const n = env.calls.length;
  env.agent.start();
  await env.clock.advance(21_000);
  assert.ok(env.calls.length > n);
  assert.equal(env.of('report').length, 1);
  env.agent.stop();
});

test('win32 / linux 上是空操作：不请求、不监视、不挂定时器', async () => {
  for (const platform of ['win32', 'linux']) {
    const env = makeEnv({ platform });
    env.agent.start();
    await env.clock.advance(3600_000);
    assert.equal(env.calls.length, 0);
    assert.equal(env.watchCalls, 0);
    assert.equal((await env.agent.reportNow()).ok, false);
    env.agent.stop();
  }
});
