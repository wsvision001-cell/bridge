'use strict';

// 长任务感知的纯逻辑：把 bridge 的三个只读探针（/api/active、/api/codex/active、
// /api/overview）归一成「在跑的轮」+「在等你回答的轮」，再与上一拍比对出要发的事件。
//
// 为什么放在主进程轮询、而不是让网页自己弹通知：窗口一藏起来渲染进程就被
// backgroundThrottling 节流（这正是安卓那边要做原生前台服务的原因）。主进程轮询
// 与窗口是否可见、前端在不在跑完全无关——「派个活出去然后去干别的」才成立。
//
// 本文件不 require electron，可直接 node --test 单测。

const { t } = require('./i18n.cjs');

// 一轮的 key 用 startedAt 而不是 sessionId：新会话的 sessionId 是开跑后才回填的，
// 用它当 key 会在回填那一拍「旧 key 消失」→ 误报完成。startedAt 一轮内恒定。
function runKey(func, run) {
  const started = Number(run?.startedAt) || 0;
  return `${func}#${started || `s:${String(run?.sessionId || '')}`}`;
}

function clip(text, max = 90) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, max);
}

// src：这条来自哪一路探针（缺省 = func 本身）。/api/active 的 ext（别的分页：Antigravity）随 Claude 那一路一起来，
// 它们的 func 是 'agy' 之类，但「这一拍探没探到」要按 'ext' 这一路判。
function makeRun(func, raw, src = func) {
  return {
    key: runKey(func, raw),
    func,
    src,
    sessionId: raw?.sessionId ? String(raw.sessionId) : '',
    userText: clip(raw?.userText),
    startedAt: Number(raw?.startedAt) || 0,
  };
}

function makeAsk(raw, func = 'claude', src = 'ask') {
  const sessionId = String(raw?.sessionId || '');
  const ts = Number(raw?.ts) || 0;
  return {
    // 同一会话可以先后问好几次：带上 ts 才能把第二问认成新问题。
    // 老 bridge 只回 pending（无 ts）时退化成「每会话只提醒一次」。ext 的卡没有 ts，用它自带的 id。
    key: `ask#${sessionId}#${ts || String(raw?.id || '')}`,
    func,
    src,
    sessionId,
    header: clip(raw?.header, 40),
    question: clip(raw?.question, 120),
    ts,
  };
}

// polls 里某一路为 null/undefined = 这一拍没探到（超时、401、bridge 重启中）。
// 这种来源必须原样保留上一拍的状态，绝不能当成「跑完了」——那会凭空弹一条完成通知。
function normalize(polls = {}) {
  const runs = [];
  const asks = [];
  const known = [];

  // 会话消息通知（服务端 src/runtime/notices.mjs，2026-11-07）：/api/active 带 notices 时，Claude 的「提问 / 完成 / 出错」
  // 改按服务端的条目出（每个会话一条、标题是会话名、分得清完成还是出错）；runs / asks 仍照算（指示灯、角标要用）。
  let notices = null;
  const claude = polls.claude;
  if (claude && typeof claude === 'object') {
    known.push('claude');
    const list = Array.isArray(claude.runs) && claude.runs.length
      ? claude.runs
      : (claude.active ? [claude] : []);
    for (const raw of list) runs.push(makeRun('claude', raw));
    if (Array.isArray(claude.notices)) notices = claude.notices.filter((n) => n && n.id).map((n) => ({
      id: String(n.id), kind: String(n.kind || ''), sub: String(n.sub || ''),
      sessionId: n.sessionId ? String(n.sessionId) : '', title: clip(n.title, 60), body: clip(n.body, 160),
      // agent：这条通知属于哪个分页（不带 = Claude；agy = Antigravity）——点开时去那一页
      ...(n.agent ? { agent: String(n.agent) } : {}),
    }));
    // ext：别的分页（Antigravity）在跑的轮与在等人的卡（服务端 src/modules/registry.mjs moduleLive）。
    // 指示灯、角标把它们算进去；它们的「完成 / 在等你」提醒走上面的 notices（带 agent），不按快照比对猜。
    if (Array.isArray(claude.ext)) {
      known.push('ext');
      for (const e of claude.ext) {
        const func = String(e?.agent || '');
        if (!func) continue;
        for (const raw of Array.isArray(e.runs) ? e.runs : []) runs.push(makeRun(func, raw, 'ext'));
        for (const raw of Array.isArray(e.asks) ? e.asks : []) asks.push(makeAsk(raw, func, 'ext'));
      }
    }
  }

  const codex = polls.codex;
  if (codex && typeof codex === 'object') {
    known.push('codex');
    if (codex.active) runs.push(makeRun('codex', codex));
  }

  const overview = polls.overview;
  if (overview && typeof overview === 'object') {
    known.push('ask');
    const detail = Array.isArray(overview.pendingDetail) ? overview.pendingDetail : null;
    if (detail) for (const raw of detail) asks.push(makeAsk(raw));
    else for (const sid of (Array.isArray(overview.pending) ? overview.pending : [])) asks.push(makeAsk({ sessionId: sid }));
  }

  return { runs, asks, known, notices };
}

const EMPTY_STATE = Object.freeze({ runs: [], asks: [] });
const NOTICE_EVENT = { question: 'ask', permission: 'ask', done: 'done', error: 'done', push: 'done' };

// prev（上一拍状态）+ next（normalize 的结果）→ 新状态 + 要发的事件 + 指示灯所需计数。
function diff(prev = EMPTY_STATE, next = { runs: [], asks: [], known: [] }) {
  const known = new Set(next.known || []);
  const prevRuns = Array.isArray(prev?.runs) ? prev.runs : [];
  const prevAsks = Array.isArray(prev?.asks) ? prev.asks : [];
  // 服务端给了按会话的通知：Claude 的完成 / 提问不再靠快照比对猜（那条路分不出完成还是出错、也没有会话名）
  const byNotice = Array.isArray(next.notices);
  const prevSeen = Array.isArray(prev?.noticeSeen) ? prev.noticeSeen : null;
  // 这台服务端出过 notices 就一直按它来：某一拍只探到 overview、没探到 active 时也别走旧路补弹一条，下一拍再按会话弹一次
  const noticeServer = byNotice || !!prevSeen;

  // 没探到的来源原样带过来（按来自哪一路探针判：ext 的轮跟 /api/active 那一路走）。
  const srcOf = (x) => x.src || x.func;
  const carriedRuns = prevRuns.filter((run) => !known.has(srcOf(run)));
  const runs = [...carriedRuns, ...next.runs];
  // 提问两路各判各的：overview 那一路（Claude）、ext 那一路（别的分页）
  const asks = [
    ...(known.has('ask') ? next.asks.filter((a) => (a.src || 'ask') === 'ask') : prevAsks.filter((a) => (a.src || 'ask') === 'ask')),
    ...(known.has('ext') ? next.asks.filter((a) => a.src === 'ext') : prevAsks.filter((a) => a.src === 'ext')),
  ];

  const events = [];
  const liveKeys = new Set(runs.map((run) => run.key));
  for (const run of prevRuns) {
    if (!known.has(srcOf(run))) continue;    // 这一拍没探到它 → 不判定
    if (liveKeys.has(run.key)) continue;
    if (noticeServer && run.func === 'claude') continue;
    if (run.src === 'ext') continue;         // 别的分页的完成由服务端的 notices 报（分得清完成还是出错、带会话名）
    events.push({
      kind: 'done',
      func: run.func,
      sessionId: run.sessionId,
      text: run.userText,
      startedAt: run.startedAt,
      elapsedMs: run.startedAt ? Math.max(0, Date.now() - run.startedAt) : 0,
    });
  }

  if (known.has('ask')) {
    const seen = new Set(prevAsks.map((ask) => ask.key));
    for (const ask of asks) {
      if (seen.has(ask.key)) continue;
      if (noticeServer && ask.func === 'claude') continue;
      if (ask.src === 'ext') continue;
      events.push({ kind: 'ask', func: ask.func, sessionId: ask.sessionId, header: ask.header, question: ask.question });
    }
  }

  // 按会话的通知：第一次见到（刚连上 / 刚重启）只记基线不补弹——那里面可能是半小时前的
  let noticeSeen = prevSeen;
  if (byNotice) {
    const had = new Set(prevSeen || []);
    if (prevSeen) {
      for (const n of next.notices) {
        if (had.has(n.id) || !NOTICE_EVENT[n.kind]) continue;
        events.push({ kind: NOTICE_EVENT[n.kind], func: n.agent || 'claude', sessionId: n.sessionId, notice: n });
      }
    }
    noticeSeen = [...new Set([...(prevSeen || []), ...next.notices.map((n) => n.id)])].slice(-200);
  }

  return {
    state: { runs, asks, ...(noticeSeen ? { noticeSeen } : {}) },
    events,
    runCount: runs.length,
    askCount: asks.length,
    busy: runs.length > 0,
  };
}

const FUNC_LABEL = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };
const label = (func) => FUNC_LABEL[func] || 'Agent';

// 通知文案。刻意不说「成功」——/api/active 只知道这一轮不在跑了，
// 分不出是答完还是报错，谎报成功比不说更糟。
const NOTICE_LABEL = {
  question: (n) => (n.sub === 'offer' ? t('建议新建会话') : t('待回复')),
  permission: (n) => (n.sub === 'plan' ? t('计划待批准') : t('待批准')),
  done: () => t('已完成'),
  error: () => t('发生错误'),
  push: () => t('提醒'),
};
function noticeNotification(n) {
  const title = n.sub === 'routine' ? t('定时任务「{name}」', { name: n.title || '' }) : (n.title || label(n.agent || 'claude'));
  const head = (NOTICE_LABEL[n.kind] || NOTICE_LABEL.push)(n);
  return { title, body: n.body ? t('{label}：{body}', { label: head, body: n.body }) : head, urgent: n.kind === 'question' || n.kind === 'permission' };
}

function notificationFor(event) {
  if (!event) return null;
  if (event.notice) return noticeNotification(event.notice);
  if (event.kind === 'ask') {
    return {
      title: t('{agent} · 待回复', { agent: label(event.func) }),
      body: event.question || event.header || '',
      urgent: true,
    };
  }
  if (event.kind === 'done') {
    const agent = label(event.func);
    const minutes = Math.round(event.elapsedMs / 60_000);
    return {
      title: event.elapsedMs >= 60_000
        ? t('{agent} · 本轮已结束（用时 {n} 分钟）', { agent, n: minutes })
        : t('{agent} · 本轮已结束', { agent }),
      body: event.text ? t('「{text}」已结束', { text: event.text }) : '',
      urgent: false,
    };
  }
  return null;
}

// 托盘 tooltip / 任务栏角标共用的一句话。
function summary({ runCount = 0, askCount = 0 } = {}, base = 'bridge') {
  if (askCount > 0) return t('{base} · {n} 个问题待回复', { base, n: askCount });
  if (runCount > 0) return t('{base} · {n} 个任务进行中', { base, n: runCount });
  return base;
}

module.exports = Object.freeze({
  EMPTY_STATE,
  normalize,
  diff,
  notificationFor,
  summary,
  runKey,
});
