'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const i18n = require('./i18n.cjs');
const { t, tc, EN } = i18n;

const CJK = /[一-鿿]/;

// 每个用例自己定语言，结束恢复默认中文（其它测试文件各跑各的进程，这里只防本文件内串味）。
function inLang(lang, fn) {
  i18n.setLang(lang);
  try { return fn(); } finally { i18n.setLang('zh'); }
}

test('默认中文：原样返回、占位照填，未收录的键也原样返回', () => {
  assert.equal(i18n.getLang(), 'zh');
  assert.equal(t('退出'), '退出');
  assert.equal(t('配对码 {code}（已复制）', { code: 'AB12' }), '配对码 AB12（已复制）');
  assert.equal(t('没收录的一句 {x}', { x: 1 }), '没收录的一句 1');
  // 占位值里的花括号不会被二次替换；缺参保留占位（调用方传 String(x) 规避）
  assert.equal(t('{name}：{error}', { name: '{a}', error: 'e' }), '{a}：e');
  assert.equal(t('找不到 {path}', {}), '找不到 {path}');
});

test('语言切换：非法值按中文，返回是否真的变了', () => {
  assert.equal(i18n.normalizeLang('en'), 'en');
  assert.equal(i18n.normalizeLang('fr'), '');
  assert.equal(i18n.setLang('zh'), false);
  assert.equal(i18n.setLang('en'), true);
  assert.equal(i18n.isEn(), true);
  assert.equal(i18n.locale(), 'en-US');
  assert.equal(i18n.setLang('xx'), true);
  assert.equal(i18n.getLang(), 'zh');
});

test('英文：查字典、填占位、按 n 取单复数；未收录的键回中文', () => {
  inLang('en', () => {
    assert.equal(t('退出'), 'Quit');
    assert.equal(t('配对码 {code}（已复制）', { code: 'AB12' }), 'Pairing code AB12 (copied)');
    assert.equal(t('{n} 个任务进行中', { n: 1 }), '1 task running');
    assert.equal(t('{n} 个任务进行中', { n: 3 }), '3 tasks running');
    assert.equal(t('没收录的一句'), '没收录的一句');
    assert.equal(tc('无此语境', '退出'), 'Quit');
  });
});

// —— 字典完整性：源码里每个 t('字面量') 都要有英文，且占位符两边一致 ——
function sourceKeys() {
  const keys = new Map();
  const top = fs.readdirSync(__dirname)
    .filter((f) => f.endsWith('.cjs') && !f.endsWith('.test.cjs') && !f.startsWith('i18n'));
  // platform/ 下的模块也会写面向用户的 t('…')，一并扫
  const sub = fs.readdirSync(path.join(__dirname, 'platform'))
    .filter((f) => f.endsWith('.cjs') && !f.endsWith('.test.cjs'))
    .map((f) => path.join('platform', f));
  const files = [...top, ...sub];
  const keyRe = /\bt\(\s*(['`])((?:\\.|(?!\1)[^\\])*)\1/g;
  for (const f of files) {
    const src = fs.readFileSync(path.join(__dirname, f), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    let m;
    while ((m = keyRe.exec(src))) {
      if (m[1] === '`' && m[2].includes('${')) continue;   // 动态键另测（见下）
      // eslint-disable-next-line no-new-func
      keys.set(Function(`return ${m[1]}${m[2]}${m[1]}`)(), f);
    }
  }
  return keys;
}

test('源码里的 t() 键全部有英文', () => {
  const keys = sourceKeys();
  assert.ok(keys.size > 150, `只扫到 ${keys.size} 个键，扫描器坏了？`);
  const missing = [...keys].filter(([k]) => !(k in EN)).map(([k, f]) => `${f}: ${k}`);
  assert.deepEqual(missing, []);
});

// mt('中文')（mac-shell.cjs 里绑了语境的包装）与 tc('语境', '中文') 不会被上面的 t() 扫描器碰到：字典键是「语境::中文」，没有时回落到无语境的键
test('源码里的 mt() / tc() 键全部有英文', () => {
  const dir = (d) => fs.readdirSync(path.join(__dirname, d)).filter((f) => f.endsWith('.cjs') && !f.endsWith('.test.cjs') && !f.startsWith('i18n')).map((f) => path.join(d, f));
  const files = [...dir('.'), ...dir('platform')];
  const str = /'((?:\\.|[^'\\])*)'/.source;
  const mtRe = new RegExp(String.raw`\bmt\(\s*${str}`, 'g');
  const tcRe = new RegExp(String.raw`\btc\(\s*${str}\s*,\s*${str}`, 'g');
  const missing = [];
  let seen = 0;
  for (const f of files) {
    const src = fs.readFileSync(path.join(__dirname, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const check = (ctx, zh) => {
      seen += 1;
      if (!(`${ctx}::${zh}` in EN) && !(zh in EN)) missing.push(`${f}: ${ctx}::${zh}`);
    };
    const menu = /\bconst\s+MENU\s*=\s*'([^']+)'/.exec(src);
    if (menu) for (const m of src.matchAll(mtRe)) check(menu[1], m[1]);
    for (const m of src.matchAll(tcRe)) check(m[1], m[2]);
  }
  assert.ok(seen > 10, `只扫到 ${seen} 个 mt() / tc() 键，扫描器坏了？`);
  assert.deepEqual(missing, []);
});

test('英文字典：占位符与键一致、无中文与直撇号/三个点', () => {
  const problems = [];
  const names = (s) => [...new Set(String(s).match(/\{\w+\}/g) || [])].sort().join();
  for (const [k, v] of Object.entries(EN)) {
    for (const s of typeof v === 'string' ? [v] : [v.one, v.other]) {
      if (typeof s !== 'string') problems.push(`复数缺 one/other：${k}`);
      else {
        if (names(s) !== names(k)) problems.push(`占位符不一致：${k} → ${s}`);
        if (CJK.test(s) || /[，。：；！？（）「」]/.test(s)) problems.push(`英文里有中文：${k}`);
        if (/'/.test(s)) problems.push(`直撇号：${s}`);
        if (/\.\.\./.test(s)) problems.push(`三个点：${s}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test('由数据决定的键（快捷键清单、危险动作问法、进行中文案）英文下不漏中文', () => {
  const shortcuts = require('./shortcuts.cjs');
  const sp = require('./server-process.cjs');
  inLang('en', () => {
    for (const g of shortcuts.GROUPS) assert.ok(g.label in EN, g.label);
    for (const a of shortcuts.ACTIONS) { assert.ok(a.label in EN, a.label); assert.ok(a.hint in EN, a.hint); }
    assert.ok('已被其它程序占用' in EN);   // main.cjs 占用失败原因，下发时 t()
    for (const p of Object.values(sp.dangerPrompts())) {
      assert.ok(!CJK.test(p.title) && !CJK.test(p.detail), JSON.stringify(p));
    }
    for (const [target, ops] of Object.entries(sp.capabilitiesFor('own', true))) {
      for (const op of ops) assert.ok(!CJK.test(sp.actionLabel(target, op)), `${target}:${op} → ${sp.actionLabel(target, op)}`);
    }
  });
});

test('英文下纯逻辑模块的文案跟着变，中文逐字不变', () => {
  const { notificationFor, summary } = require('./agent-watch.cjs');
  const sp = require('./server-process.cjs');
  const shortcuts = require('./shortcuts.cjs');
  const done = { kind: 'done', func: 'claude', text: '整理下载夹', elapsedMs: 185_000 };
  assert.equal(notificationFor(done).title, 'Claude · 这一轮跑完了（用时 3 分钟）');
  assert.equal(sp.formatUptime(90061), '1 天 1 小时');
  inLang('en', () => {
    assert.equal(notificationFor(done).title, 'Claude · Turn finished (took 3 min)');
    assert.equal(notificationFor(done).body, '“整理下载夹” finished. Click here to see the result.');
    assert.equal(notificationFor({ kind: 'ask', func: 'codex' }).title, 'Codex is waiting for your answer');
    assert.equal(summary({ runCount: 1, askCount: 0 }, 'The Bridge'), 'The Bridge · 1 task running');
    assert.equal(summary({ runCount: 0, askCount: 2 }, 'The Bridge'), 'The Bridge · 2 questions waiting for your answer');
    assert.equal(sp.formatUptime(45), '45 sec');
    assert.equal(sp.formatUptime(3700), '1 hr 1 min');
    assert.equal(sp.formatUptime(90061), '1 day 1 hr');
    assert.equal(sp.formatUptime(3 * 86400), '3 days');
    assert.equal(sp.actionLabel('server', 'restart'), 'Restarting the Bridge service…');
    assert.equal(shortcuts.patch({}, 'nope', 'Ctrl+K').error, 'Unknown action: nope');
    // 不成形的 admin.ps1 输出靠 malformed 标记识别，而不是匹配（会随语言变的）文案
    const bad = sp.parseAdminStatus('not json');
    assert.equal(bad.malformed, true);
    assert.equal(bad.error, 'admin.ps1 output isn’t JSON');
    assert.equal(sp.parseAdminStatus('{"ok":false,"error":"x"}').malformed, undefined);
  });
});
