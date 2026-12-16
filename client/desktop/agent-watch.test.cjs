'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EMPTY_STATE, normalize, diff, notificationFor, summary } = require('./agent-watch.cjs');

const claudeRun = (startedAt, sessionId = '', userText = '写个脚本') => ({
  active: true, sessionId, userText, startedAt, runs: [{ sessionId, userText, startedAt }],
});
const idle = { active: false, sessionId: null, userText: '', startedAt: 0, runs: [] };

test('一轮跑完才发完成事件，开跑与进行中都不发', () => {
  let state = EMPTY_STATE;
  let step = diff(state, normalize({ claude: claudeRun(1000), codex: { active: false }, overview: { pending: [] } }));
  assert.deepEqual(step.events, []);
  assert.equal(step.busy, true);
  assert.equal(step.runCount, 1);

  state = step.state;
  step = diff(state, normalize({ claude: claudeRun(1000), codex: { active: false }, overview: { pending: [] } }));
  assert.deepEqual(step.events, []);

  state = step.state;
  step = diff(state, normalize({ claude: idle, codex: { active: false }, overview: { pending: [] } }));
  assert.equal(step.events.length, 1);
  assert.equal(step.events[0].kind, 'done');
  assert.equal(step.events[0].func, 'claude');
  assert.equal(step.busy, false);
});

test('sessionId 开跑后才回填，不能被当成「旧轮结束 + 新轮开始」', () => {
  let step = diff(EMPTY_STATE, normalize({ claude: claudeRun(2000, ''), overview: { pending: [] } }));
  step = diff(step.state, normalize({ claude: claudeRun(2000, 'sess-abc'), overview: { pending: [] } }));
  assert.deepEqual(step.events, []);
  assert.equal(step.runCount, 1);
  // 结束事件要带上回填后的 sessionId，通知点击才能定位到那一轮。
  step = diff(step.state, normalize({ claude: idle, overview: { pending: [] } }));
  assert.equal(step.events[0].sessionId, 'sess-abc');
});

test('探针失败的那一路必须原样保留，绝不误报完成', () => {
  let step = diff(EMPTY_STATE, normalize({
    claude: claudeRun(3000, 'c1'),
    codex: { active: true, sessionId: 'x1', startedAt: 3100, userText: '改配置' },
    overview: { pending: [] },
  }));
  assert.equal(step.runCount, 2);

  // 这一拍 bridge 401/超时：三路全 null。
  step = diff(step.state, normalize({}));
  assert.deepEqual(step.events, []);
  assert.equal(step.runCount, 2, '没探到 ≠ 跑完了');

  // 只有 claude 恢复且已空闲：只该判 claude 那一轮结束，codex 那轮原样留着。
  step = diff(step.state, normalize({ claude: idle }));
  assert.equal(step.events.length, 1);
  assert.equal(step.events[0].func, 'claude');
  assert.equal(step.runCount, 1);
  assert.equal(step.state.runs[0].func, 'codex');
});

test('AskUserQuestion：新问题发一次，重复轮询不重发，答完不发', () => {
  const asking = { pending: ['s1'], pendingDetail: [{ sessionId: 's1', header: '方案', question: '用哪种方案？', ts: 500 }] };
  let step = diff(EMPTY_STATE, normalize({ claude: claudeRun(4000, 's1'), overview: asking }));
  const asks = step.events.filter((e) => e.kind === 'ask');
  assert.equal(asks.length, 1);
  assert.equal(asks[0].question, '用哪种方案？');
  assert.equal(step.askCount, 1);

  step = diff(step.state, normalize({ claude: claudeRun(4000, 's1'), overview: asking }));
  assert.deepEqual(step.events, []);

  step = diff(step.state, normalize({ claude: claudeRun(4000, 's1'), overview: { pending: [], pendingDetail: [] } }));
  assert.deepEqual(step.events, []);
  assert.equal(step.askCount, 0);

  // 同一会话再问一次（ts 变了）= 新问题，要再提醒。
  step = diff(step.state, normalize({
    claude: claudeRun(4000, 's1'),
    overview: { pending: ['s1'], pendingDetail: [{ sessionId: 's1', question: '确认删除？', ts: 900 }] },
  }));
  assert.equal(step.events.filter((e) => e.kind === 'ask').length, 1);
});

test('老 bridge 只回 pending（无 pendingDetail）时退化成每会话提醒一次', () => {
  let step = diff(EMPTY_STATE, normalize({ overview: { pending: ['s9'] } }));
  assert.equal(step.events.filter((e) => e.kind === 'ask').length, 1);
  step = diff(step.state, normalize({ overview: { pending: ['s9'] } }));
  assert.deepEqual(step.events, []);
});

test('文案不谎称成功，等回答的提醒带问题原文', () => {
  const done = notificationFor({ kind: 'done', func: 'claude', text: '整理下载夹', elapsedMs: 185_000 });
  assert.match(done.title, /本轮已结束/);
  assert.doesNotMatch(done.title, /成功/);
  assert.match(done.title, /3 分钟/);
  assert.match(done.body, /整理下载夹/);

  const ask = notificationFor({ kind: 'ask', func: 'claude', question: '要覆盖旧文件吗？' });
  assert.equal(ask.urgent, true);
  assert.match(ask.body, /要覆盖旧文件吗/);

  assert.equal(notificationFor({ kind: 'nope' }), null);
});

test('tooltip 文案：等回答优先于在跑', () => {
  assert.equal(summary({ runCount: 0, askCount: 0 }, 'bridge'), 'bridge');
  assert.equal(summary({ runCount: 2, askCount: 0 }, 'bridge'), 'bridge · 2 个任务进行中');
  assert.equal(summary({ runCount: 2, askCount: 1 }, 'bridge'), 'bridge · 1 个问题待回复');
});

test('服务端带 notices：Claude 的完成 / 提问按会话条目出，第一拍只记基线', () => {
  const n1 = { id: 'a', kind: 'done', sessionId: 's1', title: '修登录页', body: '已经修好' };
  const first = diff(EMPTY_STATE, normalize({ claude: { active: false, runs: [], notices: [n1] }, overview: { pendingDetail: [] } }));
  assert.equal(first.events.length, 0);
  // 第二拍：一轮结束（runs 里消失）不再出笼统的 done；新条目逐条出
  const prev = { ...first.state, runs: [{ key: 'claude#1', func: 'claude', sessionId: 's2', userText: 'x', startedAt: 1 }] };
  const n2 = { id: 'b', kind: 'error', sessionId: 's2', title: '跑测试', body: '额度用完' };
  const n3 = { id: 'c', kind: 'question', sub: 'question', sessionId: 's3', title: '整理下载夹', body: '要覆盖吗？' };
  const second = diff(prev, normalize({
    claude: { active: false, runs: [], notices: [n1, n2, n3] },
    overview: { pendingDetail: [{ sessionId: 's3', ts: 5, question: '要覆盖吗？' }] },
  }));
  assert.deepEqual(second.events.map((e) => [e.kind, e.sessionId, e.notice && e.notice.id]), [['done', 's2', 'b'], ['ask', 's3', 'c']]);
  const err = notificationFor(second.events[0]);
  assert.equal(err.title, '跑测试');
  assert.match(err.body, /发生错误：额度用完/);
  assert.equal(notificationFor(second.events[1]).urgent, true);
  assert.equal(second.askCount, 1);   // 角标照算
  // 第三拍：同样的条目不重复
  assert.equal(diff(second.state, normalize({ claude: { active: false, runs: [], notices: [n1, n2, n3] } })).events.length, 0);
});

test('老服务端（没有 notices）照旧按快照比对出完成', () => {
  const prev = { runs: [{ key: 'claude#1', func: 'claude', sessionId: 's', userText: 'x', startedAt: Date.now() - 1000 }], asks: [] };
  const r = diff(prev, normalize({ claude: { active: false, runs: [] } }));
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].kind, 'done');
});

test('出过 notices 的服务端：某一拍 active 没探到，overview 的新提问也不走旧路', () => {
  const base = diff(EMPTY_STATE, normalize({ claude: { active: false, runs: [], notices: [] }, overview: { pendingDetail: [] } })).state;
  const r = diff(base, normalize({ claude: null, overview: { pendingDetail: [{ sessionId: 's', ts: 9, question: '要覆盖吗？' }] } }));
  assert.equal(r.events.length, 0);
  assert.equal(r.askCount, 1);
});

test('别的分页（Antigravity）：ext 的轮进指示灯与角标，提醒只按 notices 出、点开带上是哪一页', () => {
  const agyRun = { sessionId: 'a1', userText: '跑个长任务', startedAt: 5000, pending: '' };
  const active = (ext, notices = []) => ({ ...idle, notices, ext });
  // 第一拍：agy 在跑；notices 只记基线
  let step = diff(EMPTY_STATE, normalize({ claude: active([{ agent: 'agy', label: 'Antigravity', runs: [agyRun], asks: [] }]), codex: { active: false }, overview: { pending: [] } }));
  assert.equal(step.runCount, 1);
  assert.equal(step.busy, true);
  assert.deepEqual(step.events, []);
  assert.equal(step.state.runs[0].func, 'agy');

  // 在等审批：角标 +1，但不按快照自己弹（等 notices）
  let state = step.state;
  step = diff(state, normalize({
    claude: active([{ agent: 'agy', runs: [{ ...agyRun, pending: 'permission' }], asks: [{ sessionId: 'a1', id: 'a1:perm-1', kind: 'permission', question: 'npm publish' }] }]),
    codex: { active: false }, overview: { pending: [] },
  }));
  assert.equal(step.askCount, 1);
  assert.deepEqual(step.events, []);

  // 服务端的通知来了：按它出，func 是 agy（点开去 Antigravity 页），标题用会话名
  state = step.state;
  step = diff(state, normalize({
    claude: active([{ agent: 'agy', runs: [{ ...agyRun, pending: 'permission' }], asks: [{ sessionId: 'a1', id: 'a1:perm-1', kind: 'permission', question: 'npm publish' }] }],
      [{ id: 'n1', kind: 'permission', sub: 'permission', sessionId: 'a1', title: '发版脚本', body: 'npm publish', agent: 'agy' }]),
    codex: { active: false }, overview: { pending: [] },
  }));
  assert.equal(step.events.length, 1);
  assert.equal(step.events[0].func, 'agy');
  assert.equal(step.events[0].kind, 'ask');
  assert.equal(notificationFor(step.events[0]).title, '发版脚本');

  // 跑完：轮没了不自己弹「跑完了」，等 notices 的 done；没有会话名时标题退回分页名
  state = step.state;
  step = diff(state, normalize({
    claude: active([], [{ id: 'n1', kind: 'permission', sessionId: 'a1', agent: 'agy' }, { id: 'n2', kind: 'done', sessionId: 'a1', title: '', body: '发好了', agent: 'agy' }]),
    codex: { active: false }, overview: { pending: [] },
  }));
  assert.equal(step.runCount, 0);
  assert.equal(step.askCount, 0);
  assert.equal(step.events.length, 1);
  assert.equal(step.events[0].kind, 'done');
  assert.equal(notificationFor(step.events[0]).title, 'Antigravity');

  // /api/active 这一拍没探到：agy 的轮原样保留，不误判结束
  const withRun = diff(EMPTY_STATE, normalize({ claude: active([{ agent: 'agy', runs: [agyRun], asks: [] }]), overview: { pending: [] } })).state;
  step = diff(withRun, normalize({ codex: { active: false }, overview: { pending: [] } }));
  assert.equal(step.runCount, 1);
  assert.deepEqual(step.events, []);
  // 老服务端（没有 ext 字段）：Claude 的行为不受影响
  step = diff(EMPTY_STATE, normalize({ claude: claudeRun(1000), codex: { active: false }, overview: { pending: [] } }));
  assert.equal(step.runCount, 1);
});
