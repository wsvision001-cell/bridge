'use strict';

// 壳本地页面（boot / connect / server-setup / console）的界面文案：page-i18n.js 的字典完整性，
// 以及页面里没有漏包的中文。页面是纯 HTML + 内联脚本，这里用正则抽键（被标的元素不嵌套同名标签）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PAGES = ['boot.html', 'connect.html', 'server-setup.html', 'console.html'];
const CJK = /[㐀-鿿]/;
const norm = (s) => String(s).replace(/\s+/g, ' ').trim();

// 模块里有语言状态：每个用例拿一份新实例
function load(lang) {
  delete require.cache[require.resolve('./page-i18n.js')];
  const L = require('./page-i18n.js');
  if (lang) L.set(lang);
  return L;
}
const { EN } = load();

function readPage(file) {
  const html = fs.readFileSync(path.join(__dirname, file), 'utf8');
  const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  // 页面自己的外置脚本（server-setup.html 的 wizard/*.js）一并扫：文案写在那里
  for (const m of html.matchAll(/<script src="(wizard\/[\w-]+\.js)"><\/script>/g)) scripts.push(fs.readFileSync(path.join(__dirname, m[1]), 'utf8'));
  const markup = html
    .replace(/<script[\s\S]*?<\/script>/g, '')
    .replace(/<style[\s\S]*?<\/style>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  return { html, scripts, markup };
}

const unquote = (q, body) => Function(`return ${q}${body}${q}`)();   // eslint-disable-line no-new-func
const LIT = String.raw`(['\x60])((?:\\.|(?!\1)[^\\\n])*)\1`;
// T('…') / L.T('…') / L.N('…') / L.tr('…') 与 L.text(el, '…')：只收「整个参数就是一个字面量」的（后面紧跟 , 或 )）
const KEY_CALL = new RegExp(String.raw`\b(?:T|N|tr)\(\s*` + LIT + String.raw`(?=\s*[,)])`, 'g');
const TEXT_CALL = new RegExp(String.raw`\btext\(\s*[^,()]*(?:\([^()]*\))?[^,()]*,\s*` + LIT + String.raw`(?=\s*[,)])`, 'g');

// L.tc('语境', '…')：字典键 '语境::…'
const TC_CALL = /\btc\(\s*'([^'\n]*)'\s*,\s*(['`])((?:\\.|(?!\2)[^\\\n])*)\2(?=\s*[,)])/g;

function scriptKeys(src) {
  const keys = [];
  for (const re of [KEY_CALL, TEXT_CALL]) {
    for (const m of src.matchAll(re)) keys.push(unquote(m[1], m[2]));
  }
  for (const m of src.matchAll(TC_CALL)) keys.push(`${m[1]}::${unquote(m[2], m[3])}`, unquote(m[2], m[3]));
  return keys;
}

function markupKeys(markup) {
  const keys = [];
  for (const m of markup.matchAll(/<([a-z][a-z0-9]*)\b[^>]*?\sdata-i18n(?=[\s>])[^>]*>([\s\S]*?)<\/\1>/g)) keys.push(norm(m[2]));
  for (const m of markup.matchAll(/<[a-z][^>]*\sdata-i18n-attr="([^"]+)"[^>]*>/g)) {
    for (const name of m[1].split(/[\s,]+/).filter(Boolean)) {
      const a = new RegExp(String.raw`\s${name}="([^"]*)"`).exec(m[0]);
      assert.ok(a, `${name} 属性不存在：${m[0]}`);
      keys.push(a[1]);
    }
  }
  return keys;
}

test('每页都先加载 page-i18n.js，再在脚本开头 apply()', () => {
  for (const file of PAGES) {
    const { html } = readPage(file);
    const src = html.indexOf('<script src="page-i18n.js"></script>');
    assert.ok(src > 0 && src < html.indexOf('</head>'), `${file}：<head> 里没有 page-i18n.js`);
    assert.ok(html.indexOf('window.PageI18n') > src, `${file}：没用 PageI18n`);
    assert.match(html, /L\.apply\(\);/, `${file}：没调 L.apply()`);
  }
});

test('页面里的键全部有英文', () => {
  const missing = [];
  let count = 0;
  for (const file of PAGES) {
    const { scripts, markup } = readPage(file);
    const keys = [...markupKeys(markup), ...scripts.flatMap(scriptKeys)];
    count += keys.length;
    for (const k of keys) if (!(k in EN)) missing.push(`${file}: ${k}`);
  }
  assert.ok(count > 150, `只扫到 ${count} 个键，扫描器坏了？`);
  assert.deepEqual(missing, []);
});

test('页面里没有漏包的中文（标记、属性、脚本字面量）', () => {
  const leftovers = [];
  for (const file of PAGES) {
    const { scripts, markup } = readPage(file);
    // 标记：去掉 data-i18n 元素整段、data-i18n-attr 声明过的属性值，剩下的不该再有中文
    let rest = markup.replace(/<([a-z][a-z0-9]*)\b[^>]*?\sdata-i18n(?=[\s>])[^>]*>[\s\S]*?<\/\1>/g, '');
    rest = rest.replace(/<[a-z][^>]*\sdata-i18n-attr="([^"]+)"[^>]*>/g, (tag, names) => names.split(/[\s,]+/)
      .reduce((t, name) => t.replace(new RegExp(String.raw`(\s${name}=")[^"]*"`), '$1"'), tag));
    for (const line of rest.split('\n')) if (CJK.test(line)) leftovers.push(`${file}: ${line.trim()}`);
    // 脚本：去注释；整行带 i18n-ignore 的放过（日志行、与原先拼法相同的整句键等）；键调用里的字面量放过
    for (const src of scripts) {
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '');
      for (const raw of code.split('\n')) {
        if (/i18n-ignore/.test(raw) || /\bconsole\.\w+\(/.test(raw)) continue;
        const line = raw.replace(/(^|\s)\/\/.*$/, '$1').replace(KEY_CALL, 'T()').replace(TEXT_CALL, 'text()').replace(TC_CALL, 'tc()');
        for (const m of line.matchAll(new RegExp(LIT, 'g'))) {
          if (CJK.test(m[2])) leftovers.push(`${file}: ${raw.trim()}`);
        }
      }
    }
  }
  assert.deepEqual(leftovers, []);
});

test('英文字典：占位符与键一致、无中文与直撇号/三个点', () => {
  const problems = [];
  const names = (s) => [...new Set(String(s).match(/\{\w+\}/g) || [])].sort().join();
  // 内联标记（<br> 除外：英文按自己的行长断行，可增可减）两边要一致
  const tags = (s) => (String(s).match(/<\/?(?!br>)[a-z]+>/g) || []).sort().join();
  for (const [k, v] of Object.entries(EN)) {
    for (const s of typeof v === 'string' ? [v] : [v.one, v.other]) {
      if (typeof s !== 'string') { problems.push(`复数缺 one/other：${k}`); continue; }
      if (names(s) !== names(k)) problems.push(`占位符不一致：${k} → ${s}`);
      if (CJK.test(s) || /[，。：；！？（）「」　]/.test(s)) problems.push(`英文里有中文：${k} → ${s}`);
      if (/'/.test(s)) problems.push(`直撇号：${s}`);
      if (/\.\.\./.test(s)) problems.push(`三个点：${s}`);
      if (/<(?!\/?(?:b|br|code)>)/.test(s)) problems.push(`只允许 <b> <br> <code>：${s}`);
      if (tags(k) !== tags(s)) problems.push(`内联标记没对上：${k} → ${s}`);
    }
  }
  assert.deepEqual(problems, []);
});

test('中文逐字不变；英文取词、占位、单复数', () => {
  const zh = load('zh');
  assert.equal(zh.lang(), 'zh');
  for (const k of Object.keys(EN)) assert.equal(zh.T(k), k);
  // 原先手拼的几句，改成模板后中文输出逐字相同
  assert.equal(zh.T('{url}（本机）', { url: 'http://127.0.0.1:8787/' }), 'http://127.0.0.1:8787/' + '（本机）');
  assert.equal(zh.T('{h} 小时 {m} 分钟', { h: 2, m: 5 }), 2 + ' 小时' + ' ' + 5 + ' 分钟');
  assert.equal(zh.T('{n} 天 {h} 小时', { n: 1, h: 1 }), 1 + ' 天' + ' ' + 1 + ' 小时');
  assert.equal(zh.T('端口被 {name}（PID {pid}）占着', { name: 'node.exe', pid: 42 }), '端口被 ' + 'node.exe' + '（PID ' + 42 + '）占着');
  assert.equal(zh.T('{url}　·　{where}　·　admin.ps1：{error}', { url: 'u', where: 'w', error: 'e' }), 'u' + '　·　' + 'w' + '　·　admin.ps1：' + 'e');
  assert.equal(zh.T('服务 {server} · 隧道 {tunnel} · 看门狗 {watchdog}', { server: '✓', tunnel: '✓', watchdog: '✗' }), '服务 ✓ · 隧道 ✓ · 看门狗 ✗');
  assert.equal(zh.T('同一网络中的手机可访问 {url}（{nic}）', { url: 'http://192.168.1.5:8787/', nic: 'WLAN' }), '同一网络中的手机可访问 http://192.168.1.5:8787/（WLAN）');
  assert.equal(zh.tr('无法创建或写入工作空间：Z:\\ws（ENOENT）'), '无法创建或写入工作空间：Z:\\ws（ENOENT）');
  assert.equal(zh.tc('admin', '安装自启'), '安装自启');

  const en = load('en');
  assert.equal(en.lang(), 'en');
  assert.equal(en.T('开始设置'), 'Get started');
  assert.equal(en.T('{n} 天', { n: 1 }), '1 day');
  assert.equal(en.T('{n} 天 {h} 小时', { n: 3, h: 2 }), '3 days 2 hr');
  assert.equal(en.T('同一网络中的手机可访问 {url}（{nic}）', { url: 'http://192.168.1.5:8787/', nic: 'WLAN' }), 'Phones on the same network can open http://192.168.1.5:8787/ (WLAN)');
  assert.equal(en.T('订阅账号池中已有 {n} 个令牌，当前使用「{label}」。留空则保持不变。', { n: 2, label: 'A' }), 'The subscription account pool has 2 tokens, and “A” is in use. Leave this blank to keep it.');
  assert.equal(en.T('没收录的一句'), '没收录的一句');
  assert.equal(en.tc('admin', '安装自启'), 'Install');
  assert.equal(en.tc('admin', '启动'), 'Start');   // 没有语境条目就回落普通键
  // 占位值里的花括号不被二次替换
  assert.equal(en.T('失败：{error}', { error: '{x}' }), 'Failed: {x}');
});

test('tr()：agent 模块 / 服务端原样抛的中文报错按模板翻，捕获片段再翻一层；认不出的原样', () => {
  const en = load('en');
  // client/agent/server-setup.mjs 写配置前的校验
  assert.equal(en.tr('工作空间需填写绝对路径，例如：D:\\bridge-vault。'), 'Enter an absolute workspace path, for example D:\\bridge-vault.');
  assert.equal(en.tr('工作空间不能位于系统目录中：C:\\Windows\\bridge'), 'The workspace can’t be in a system folder: C:\\Windows\\bridge');
  assert.equal(en.tr('无法创建或写入工作空间：Z:\\ws（ENOENT）'), 'Couldn’t create or write to the workspace: Z:\\ws (ENOENT)');
  // 服务端 runtime/public-access.mjs 的提示：模板里的 {label} 也是中文，再翻一层
  assert.equal(
    en.tr('此服务器的隧道由本机脚本（admin.ps1 / task-tunnel.vbs）托管，不会在此另行启动隧道。'),
    'This server’s tunnel is managed by local scripts (admin.ps1 / task-tunnel.vbs), so no extra tunnel is started here.',
  );
  assert.equal(en.tr('正在下载 cloudflared 2026.9.3（42%）…'), 'Downloading cloudflared 2026.9.3 (42%)…');
  assert.equal(en.tr('使用命名隧道需先粘贴隧道令牌'), 'Paste the tunnel token first for a named tunnel');
  assert.equal(en.tr('fetch failed'), 'fetch failed');
  assert.equal(en.tr('完全没见过的中文报错'), '完全没见过的中文报错');
  assert.equal(en.tr(''), '');
});

test('控制台 toast 与确认按钮：每个合法的 目标:动作 组合英文下都有整句', () => {
  const { scripts } = readPage('console.html');
  const src = scripts.join('\n');
  const table = (name) => Object.fromEntries([...new RegExp(String.raw`const ${name} = \{([^}]*)\}`).exec(src)[1]
    .matchAll(/(\w+): L\.N\('([^']*)'\)/g)].map((m) => [m[1], m[2]]));
  const OPS = table('OPS');
  const NAMES = table('NAMES');
  assert.equal(Object.keys(OPS).length, 5);
  const caps = require('./server-process.cjs').capabilitiesFor('attach', true);
  const en = load('en');
  let combos = 0;
  for (const [target, ops] of Object.entries(caps)) {
    for (const op of ops) {
      combos++;
      assert.ok(OPS[op], `${target}:${op} 没有动作名`);
      const nm = NAMES[target] || '', sep = /^[A-Za-z]/.test(nm) ? ' ' : '';
      for (const key of ['正在' + OPS[op] + sep + nm + '…', '已' + OPS[op] + sep + nm]) {
        assert.ok(key in EN, `缺整句：${key}`);
        assert.ok(!CJK.test(en.T(key)), key);
      }
      assert.ok(!CJK.test(en.T(OPS[op])), OPS[op]);
    }
  }
  assert.ok(combos >= 11, `只核对了 ${combos} 个组合`);
});
