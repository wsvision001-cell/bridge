'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const i18n = require('./i18n.cjs');
const ko = require('./keep-online.cjs');

test('只有「本壳托管的本机服务端在跑 + 开关开着 + 插着电」才拦睡眠', () => {
  const base = { enabled: true, managed: true, serverUp: true, onBattery: false };
  assert.equal(ko.keepOnlineWanted(base), true);
  assert.equal(ko.keepOnlineWanted({ ...base, onBattery: null }), true, '读不出电源（台式机）按插电算');
  assert.equal(ko.keepOnlineWanted({ ...base, onBattery: true }), false, '用电池时不拦');
  assert.equal(ko.keepOnlineWanted({ ...base, enabled: false }), false, '开关关了不拦');
  assert.equal(ko.keepOnlineWanted({ ...base, managed: false }), false, '附着形态 / 连远端不归它管');
  assert.equal(ko.keepOnlineWanted({ ...base, serverUp: false }), false, '服务端停着（控制台里点了停止）不拦');
  assert.equal(ko.keepOnlineWanted(), false);
  assert.equal(ko.keepOnlineWanted({ managed: true, serverUp: true }), true, '开关默认开');
});

test('powercfg 输出：标签随语言变，只认结构取交流 / 直流两行', () => {
  const zh = [
    '电源方案 GUID: 381b4222-f694-41f0-9685-ff5bb260df2e  (平衡)',
    '  GUID 别名: SCHEME_BALANCED',
    '  子组 GUID: 238c9fa8-0aad-41ed-83f4-97be242c8f20  (睡眠)',
    '    GUID 别名: SUB_SLEEP',
    '    电源设置 GUID: 29f6c1db-86da-48c5-9fdb-f2b67b1f44da  (在此时间后睡眠)',
    '      GUID 别名: STANDBYIDLE',
    '      最小可能的设置: 0x00000000',
    '      最大可能的设置: 0xffffffff',
    '      可能的设置增量: 0x00000001',
    '      可能的设置单位: 秒',
    '    当前交流电源设置索引: 0x00000708',
    '    当前直流电源设置索引: 0x00000384',
    '',
  ].join('\r\n');
  assert.deepEqual(ko.parseStandbyIdle(zh), { ac: 1800, dc: 900 });
  const en = zh.replace('当前交流电源设置索引', 'Current AC Power Setting Index').replace('当前直流电源设置索引', 'Current DC Power Setting Index')
    .replace('0x00000708', '0x00000000');
  assert.deepEqual(ko.parseStandbyIdle(en), { ac: 0, dc: 900 }, '0 = 从不睡眠');
  // 只有交流一行（没有电池的机器上有的版本不打直流）
  assert.deepEqual(ko.parseStandbyIdle(zh.replace(/\r\n    当前直流电源设置索引: 0x00000384/, '')), { ac: 1800, dc: null });
  // 读不出：空串 / 报错文字 / 只有设置块头
  assert.deepEqual(ko.parseStandbyIdle(''), { ac: null, dc: null });
  assert.deepEqual(ko.parseStandbyIdle('参数无效 -- 请尝试 "/?" 获取帮助'), { ac: null, dc: null });
  assert.deepEqual(ko.parseStandbyIdle(zh.split('\r\n').slice(0, 10).join('\r\n')), { ac: null, dc: null }, '单位行之后没有值');
});

test('秒换分钟：0 是从不睡眠，至少 1 分钟，读不出为 null', () => {
  assert.equal(ko.toMinutes(1800), 30);
  assert.equal(ko.toMinutes(0), 0);
  assert.equal(ko.toMinutes(20), 1);
  assert.equal(ko.toMinutes(null), null);
  assert.equal(ko.toMinutes(-1), null);
  assert.equal(ko.toMinutes('x'), null);
});

test('托盘小字：开 / 用电池 / 关（按电源计划写清多久后睡）', () => {
  assert.equal(ko.keepOnlineLine({ enabled: true }), '接通电源时不会因闲置而睡眠，屏幕照常关闭');
  assert.equal(ko.keepOnlineLine({ enabled: true, onBattery: true }), '使用电池时照常睡眠，接通电源后恢复保持在线');
  assert.equal(ko.keepOnlineLine({ enabled: false, acSleepMin: 30 }), '关闭时，电脑将在插电闲置 30 分钟后进入睡眠');
  assert.equal(ko.keepOnlineLine({ enabled: false, acSleepMin: 0 }), '关闭时，电源计划已设为不自动睡眠');
  assert.equal(ko.keepOnlineLine({ enabled: false }), '关闭时，电脑按电源计划进入睡眠');
  i18n.setLang('en');
  try {
    assert.equal(ko.keepOnlineLine({ enabled: false, acSleepMin: 1 }), 'Off: plugged in, this computer sleeps after 1 minute idle');
    assert.equal(ko.keepOnlineLine({ enabled: false, acSleepMin: 30 }), 'Off: plugged in, this computer sleeps after 30 minutes idle');
    assert.ok(!/[一-鿿]/.test(ko.keepOnlineLine({ enabled: true, onBattery: true })));
  } finally { i18n.setLang('zh'); }
});

test('持有 / 放掉：只在状态变了时动手，哨兵用 null（第一个 id 是 0）', () => {
  const calls = [];
  const logs = [];
  let next = 0;
  const ctl = ko.createKeepOnline({
    start: () => { calls.push('start'); return next++; },
    stop: (id) => calls.push('stop ' + id),
    log: (line) => logs.push(line),
  });
  assert.equal(ctl.apply(true, '就绪'), true);
  assert.equal(ctl.apply(true), true, '已持有：不再 start');
  assert.equal(ctl.holding(), true);
  assert.equal(ctl.apply(false, '用电池'), false);
  assert.equal(ctl.apply(false), false, '已放掉：不再 stop');
  assert.equal(ctl.apply(true), true);
  assert.deepEqual(calls, ['start', 'stop 0', 'start']);
  assert.equal(logs.length, 3);
  assert.match(logs[0], /开（就绪）/);
  assert.match(logs[1], /关（用电池）/);
});

test('start 抛错不留半截状态，下次还能再试', () => {
  let fail = true;
  const ctl = ko.createKeepOnline({
    start: () => { if (fail) throw new Error('boom'); return 7; },
    stop: () => {},
  });
  assert.equal(ctl.apply(true), false);
  assert.equal(ctl.holding(), false);
  fail = false;
  assert.equal(ctl.apply(true), true);
});

test('电源计划读取器：ttl 内复用、同时到的合并，变了才回调；读失败当读不出', async () => {
  let clock = 1000;
  let runs = 0;
  let text = '可能的设置单位: 秒\n当前交流电源设置索引: 0x00000708\n当前直流电源设置索引: 0x00000384\n';
  const changes = [];
  const r = ko.createSleepPlanReader({ run: async () => { runs += 1; return text; }, ttlMs: 60_000, now: () => clock, onChange: (v) => changes.push(v) });
  assert.equal(r.cachedAcMinutes(), null, '还没读过：先回 null，后台去读');
  const [a, b] = await Promise.all([r.load(), r.load()]);
  assert.deepEqual(a, { ac: 1800, dc: 900 });
  assert.equal(a, b);
  assert.equal(runs, 1, '同时到的合并成一次');
  assert.equal(r.cachedAcMinutes(), 30);
  clock += 30_000;
  await r.load();
  assert.equal(runs, 1, 'ttl 内复用');
  assert.deepEqual(changes, [], '第一次读到不算「变了」');
  clock += 60_000;
  text = text.replace('0x00000708', '0x00000000');
  assert.deepEqual(await r.load(), { ac: 0, dc: 900 });
  assert.equal(runs, 2);
  assert.deepEqual(changes, [{ ac: 0, dc: 900 }]);
  const failing = ko.createSleepPlanReader({ run: async () => { throw new Error('no powercfg'); } });
  assert.deepEqual(await failing.load(), { ac: null, dc: null });
});
