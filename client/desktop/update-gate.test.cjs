'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const i18n = require('./i18n.cjs');
const gate = require('./update-gate.cjs');

const CJK = /[一-鿿]/;
function inLang(lang, fn) {
  i18n.setLang(lang);
  try { return fn(); } finally { i18n.setLang('zh'); }
}

test('本机点更新：没轮在跑、也不是临时地址就不问；有轮在跑问三选一，默认「空闲后自动更新」', () => {
  assert.equal(gate.installPrompt({ name: 'X', live: 0, temporary: false }), null);
  const p = gate.installPrompt({ name: 'X', live: 3, temporary: false });
  assert.equal(p.options.buttons.length, 3);
  assert.deepEqual(p.choices, [gate.INSTALL_CHOICE.IDLE, gate.INSTALL_CHOICE.NOW, gate.INSTALL_CHOICE.CANCEL]);
  assert.equal(p.choices[p.options.defaultId], gate.INSTALL_CHOICE.IDLE);
  assert.equal(p.choices[p.options.cancelId], gate.INSTALL_CHOICE.CANCEL);
  assert.match(p.options.message, /3 个对话/);
  assert.doesNotMatch(p.options.detail, /临时地址/);
});

test('本机点更新：临时地址时一定先问，说清地址会变', () => {
  const only = gate.installPrompt({ live: 0, temporary: true });
  assert.deepEqual(only.choices, [gate.INSTALL_CHOICE.IDLE, gate.INSTALL_CHOICE.CANCEL]);
  assert.match(only.options.detail, /临时地址/);
  const both = gate.installPrompt({ live: 1, temporary: true });
  assert.equal(both.options.buttons.length, 3);
  assert.match(both.options.detail, /临时地址/);
});

test('重新配置：有轮在跑或临时地址才问；有轮在跑时默认取消', () => {
  assert.equal(gate.reconfigurePrompt({ live: 0, temporary: false }), null);
  const busy = gate.reconfigurePrompt({ live: 2 });
  assert.equal(busy.defaultId, 1);
  assert.equal(busy.cancelId, 1);
  assert.match(busy.detail, /2 个对话/);
  const temp = gate.reconfigurePrompt({ temporary: true });
  assert.equal(temp.defaultId, 0);
  assert.match(temp.detail, /临时地址/);
});

test('远程更新：不托管服务端照旧直接装；托管着就等空闲；托管着且临时地址直接拒绝', () => {
  assert.deepEqual(gate.remoteDecision({ hosting: false, temporary: true }), { action: 'now' });
  assert.deepEqual(gate.remoteDecision({ hosting: true, temporary: false }), { action: 'idle' });
  const r = gate.remoteDecision({ hosting: true, temporary: true });
  assert.equal(r.action, 'refuse');
  assert.match(r.reason, /临时地址/);
});

test('英文：确认框与说明里没有中文，占位符都填上了', () => {
  inLang('en', () => {
    const p = gate.installPrompt({ name: 'Bridge', live: 1, temporary: true });
    const text = [p.options.title, p.options.message, p.options.detail, ...p.options.buttons].join('\n');
    assert.doesNotMatch(text, CJK);
    assert.doesNotMatch(text, /\{\w+\}/);
    assert.match(p.options.message, /^1 conversation is/);
    assert.match(gate.installPrompt({ live: 4 }).options.message, /^4 conversations are/);
    const rc = gate.reconfigurePrompt({ live: 2, temporary: true });
    assert.doesNotMatch([rc.title, rc.message, rc.detail, ...rc.buttons].join('\n'), CJK);
    assert.doesNotMatch(gate.remoteDecision({ hosting: true, temporary: true }).reason, CJK);
    assert.doesNotMatch(gate.installerExitText(3), CJK);
    const n = gate.afterUpdateNotice({ version: '1.2.3', hosting: true });
    assert.doesNotMatch(n.title + n.body, CJK);
  });
});

// —— 字典完整性：本模块与 main.cjs 里每个 ut('字面量') 都要有英文（UPDATE_EN 或 i18n-en.cjs），占位符两边一致、风格同 i18n.test ——
test('ut() 的键全部有英文，占位符一致、无中文与直撇号/三个点', () => {
  const keys = new Map();
  const re = /\but\(\s*(['`])((?:\\.|(?!\1)[^\\])*)\1/g;
  for (const f of ['update-gate.cjs', 'main.cjs']) {
    const src = fs.readFileSync(path.join(__dirname, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    let m;
    // eslint-disable-next-line no-new-func
    while ((m = re.exec(src))) keys.set(Function(`return ${m[1]}${m[2]}${m[1]}`)(), f);
  }
  assert.ok(keys.size >= 20, `只扫到 ${keys.size} 个键，扫描器坏了？`);
  const names = (s) => [...new Set(String(s).match(/\{\w+\}/g) || [])].sort().join();
  const problems = [];
  for (const [k, f] of keys) {
    const v = i18n.EN[k] !== undefined ? i18n.EN[k] : gate.UPDATE_EN[k];
    if (v === undefined) { problems.push(`${f}: 缺英文 ${k}`); continue; }
    for (const s of typeof v === 'string' ? [v] : [v.one, v.other]) {
      if (CJK.test(s)) problems.push(`英文里有中文：${k}`);
      if (/'/.test(s)) problems.push(`直撇号：${k}`);
      if (/\.\.\./.test(s)) problems.push(`三个点：${k}`);
      if (names(s) !== names(k)) problems.push(`占位符不一致：${k}`);
    }
  }
  assert.deepEqual(problems, []);
});

test('安装器退出码说人话；成功（0）与未知码不额外说', () => {
  assert.equal(gate.installerExitText(0), '');
  assert.equal(gate.installerExitText(99), '');
  assert.match(gate.installerExitText(7), /占着安装目录/);
  assert.match(gate.installerExitText(5), /被其他程序占用/);
  assert.match(gate.installerExitText(-2), /没能按时退出/);
});

test('回执：容 BOM，坏的 / 没退出码的回 null，版本号只留安全字符', () => {
  assert.deepEqual(gate.readReceipt('\uFEFF{"exit":0,"version":"1.2.3","at":"x"}'), { exit: 0, version: '1.2.3', at: 'x' });
  assert.equal(gate.readReceipt(''), null);
  assert.equal(gate.readReceipt('{"version":"1"}'), null);
  assert.equal(gate.readReceipt('{"exit":3,"version":"1<2>"}').version, '12');
});

test('等服务端让位：在等 / 在走 / 不等了 / 走了', () => {
  const now = 100_000;
  assert.equal(gate.handoffPhase({ restart: { pending: true } }, { now, requestedAt: 0 }), 'waiting');
  assert.equal(gate.handoffPhase({ restart: { going: true } }, { now }), 'going');
  // 刚发出请求还没挂上：给宽限，不当成被取消
  assert.equal(gate.handoffPhase({ restart: { pending: false } }, { now, requestedAt: now - 2000 }), 'waiting');
  assert.equal(gate.handoffPhase({ restart: { pending: false } }, { now, requestedAt: now - 20_000 }), 'dropped');
  assert.equal(gate.handoffPhase({}, { now, requestedAt: now - 20_000 }), 'dropped');
  assert.equal(gate.handoffPhase(null, { misses: 1 }), 'waiting');
  assert.equal(gate.handoffPhase(null, { misses: 2 }), 'gone');
});

test('小助手脚本：落成 .ps1 走 -File（不用 -EncodedCommand），路径进单引号字面量（单引号双写）；不给参数就不带 -ArgumentList', () => {
  const dir = "C:\\Users\\O'Neil 用户\\updates";
  const h = gate.relaunchHelper({
    dir, waitPid: 4242, installer: "C:\\Users\\O'Neil 用户\\setup (1).exe", installerArgs: '/VERYSILENT /LOG="C:\\a b\\install.log"',
    receipt: 'C:\\r\\receipt.json', version: '1.2.3<x>', relaunch: { exe: 'C:\\app\\bridge-client.exe', args: [] },
  });
  assert.equal(h.file, 'powershell.exe');
  // 两层都是明文脚本文件：外层只起内层（隐藏窗口）、等它报到；内层才是装更新的脚本
  assert.ok(!h.args.includes('-EncodedCommand'));
  assert.doesNotMatch(h.outer + h.script, /EncodedCommand/);
  assert.equal(h.args[h.args.length - 2], '-File');
  assert.equal(h.args[h.args.length - 1], h.outerPath);
  assert.equal(h.innerPath, path.join(dir, 'install-helper.ps1'));
  assert.match(h.outer, /Start-Process -FilePath 'powershell\.exe' -WindowStyle Hidden -ArgumentList '[^']*-File "C:\\Users\\O''Neil 用户\\updates\\install-helper\.ps1"'/);
  // 外层：等报到标记，等不到写作废标记、以 3 退出
  assert.match(h.outer, /Test-Path -LiteralPath 'C:\\Users\\O''Neil 用户\\updates\\install-helper\.started'\) \{ exit 0 \}/);
  assert.match(h.outer, /install-helper\.cancel'[^\n]*\r\nexit 3$/);
  // 内层：第一件事报到，写不了就不往下走；看见作废标记就不装
  assert.match(h.script.split('\r\n')[1], /WriteAllText\('C:\\Users\\O''Neil 用户\\updates\\install-helper\.started', \[string\]\$PID\) \} catch \{ exit 4 \}/);
  assert.match(h.script, /elseif \(Test-Path -LiteralPath '(?:[^']|'')*install-helper\.cancel'\) \{ \$code = -3 \}/);
  assert.match(h.script, /\$waitPid = 4242/);
  assert.match(h.script, /-FilePath 'C:\\Users\\O''Neil 用户\\setup \(1\)\.exe' -ArgumentList '\/VERYSILENT \/LOG="C:\\a b\\install\.log"'/);
  assert.match(h.script, /"version":"1\.2\.3x"/);
  assert.match(h.script, /\$code -ne -3 -and[^\n]*Start-Process -FilePath 'C:\\app\\bridge-client\.exe' \}/);   // 没参数：不带 -ArgumentList（空串会让 PowerShell 报错）
  const plain = gate.relaunchHelper({ dir: 'C:\\x', installer: 'x.exe' });
  assert.doesNotMatch(plain.script, /ArgumentList|WriteAllText\('C:\\r|bridge-client/);
  assert.throws(() => gate.relaunchHelper({ dir: 'C:\\x' }), /installer/);
  assert.throws(() => gate.relaunchHelper({ installer: 'x.exe' }), /dir/);
});

test('小助手落盘：两段脚本带 BOM（PowerShell 5.1 按 UTF-8 读中文路径），清掉上一次的报到 / 作废标记', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-upd-files-'));
  try {
    const h = gate.relaunchHelper({ dir, installer: 'C:\\装\\x.exe' });
    fs.writeFileSync(h.marker, 'old');
    fs.writeFileSync(h.cancel, 'old');
    gate.writeHelperFiles(h);
    assert.equal(fs.existsSync(h.marker), false);
    assert.equal(fs.existsSync(h.cancel), false);
    for (const [file, text] of [[h.innerPath, h.script], [h.outerPath, h.outer]]) {
      const buf = fs.readFileSync(file);
      assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
      assert.equal(buf.subarray(3).toString('utf8'), text);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// —— 真跑一次（只在 Windows）：等进程退出 → 跑「安装器」→ 写回执 → 拉起；路径带空格、单引号和中文 ——
const isWin = process.platform === 'win32';
const PS = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const CMD = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
function waitFor(file, ms) {
  const deadline = Date.now() + ms;
  return new Promise((resolve) => {
    const tick = () => {
      if (fs.existsSync(file)) return resolve(true);
      if (Date.now() > deadline) return resolve(false);
      setTimeout(tick, 200);
    };
    tick();
  });
}
function runHelper(h) {
  gate.writeHelperFiles(h);
  return new Promise((resolve, reject) => {
    const c = spawn(h.file, h.args, { windowsHide: true, stdio: 'ignore' });
    c.once('error', reject);
    c.once('exit', resolve);
  });
}

test('小助手真跑：内层报到后外层才以 0 退出；等被等的进程退出后才装，回执记下安装器退出码，装完拉起', { skip: !isWin, timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge upd 更新'q-"));
  try {
    const ran = path.join(dir, 'installer ran.txt');
    const relaunched = path.join(dir, 'relaunched.txt');
    const receipt = path.join(dir, 'receipt.json');
    const script = path.join(dir, 'relaunch me.js');
    fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(relaunched)}, process.argv.slice(2).join(' '))`);
    // 被等的进程：3 秒后退出
    const shell = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'ignore', windowsHide: true });
    const t0 = Date.now();
    const h = gate.relaunchHelper({
      dir, waitPid: shell.pid, waitMs: 20_000,
      installer: CMD,
      installerArgs: `/c echo done> "${ran}" & exit 3`,
      receipt, version: '9.9.9',
      relaunch: { exe: process.execPath, args: [`"${script}"`, '--hidden'] },
      powershell: PS,
    });
    assert.equal(await runHelper(h), 0, '外层没等到内层报到');
    assert.ok(fs.existsSync(h.marker), '外层以 0 退出时内层还没报到');
    assert.ok(await waitFor(receipt, 30_000), '没写回执');
    assert.ok(Date.now() - t0 >= 2800, '没等被等的进程退出就装了');
    assert.ok(fs.existsSync(ran), '「安装器」没跑');
    const r = gate.readReceipt(fs.readFileSync(receipt, 'utf8'));
    assert.equal(r.exit, 3);
    assert.equal(r.version, '9.9.9');
    assert.ok(await waitFor(relaunched, 15_000), '装完没拉起');
    assert.equal(fs.readFileSync(relaunched, 'utf8'), '--hidden');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('小助手真跑：被等的进程到点还在就不装、不拉起，回执 exit=-2', { skip: !isWin, timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-upd-alive-'));
  const shell = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });
  try {
    const ran = path.join(dir, 'ran.txt');
    const receipt = path.join(dir, 'receipt.json');
    const h = gate.relaunchHelper({
      dir, waitPid: shell.pid, waitMs: 1000,
      installer: CMD,
      installerArgs: `/c echo done> "${ran}"`,
      receipt, version: '1.0.0',
      relaunch: { exe: process.execPath, args: ['-e', '"process.exit(0)"'] },
      powershell: PS,
    });
    assert.equal(await runHelper(h), 0);
    assert.ok(await waitFor(receipt, 30_000), '没写回执');
    assert.equal(fs.existsSync(ran), false);
    assert.equal(gate.readReceipt(fs.readFileSync(receipt, 'utf8')).exit, -2);
  } finally {
    try { shell.kill(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('小助手真跑：内层没报到（被拦）时外层以非 0 退出并留作废标记——壳据此退回老路，不会「壳退了却没人装」', { skip: !isWin, timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-upd-blocked-'));
  try {
    const h = gate.relaunchHelper({ dir, startWaitMs: 1500, installer: CMD, installerArgs: '/c exit 0', powershell: PS });
    gate.writeHelperFiles(h);
    // 模拟杀软把内层脚本内容拦掉 / 清空：起得来，但不报到
    fs.writeFileSync(h.innerPath, '\uFEFFexit 0', 'utf8');
    const code = await new Promise((resolve, reject) => {
      const c = spawn(h.file, h.args, { windowsHide: true, stdio: 'ignore' });
      c.once('error', reject);
      c.once('exit', resolve);
    });
    assert.notEqual(code, 0);
    assert.ok(fs.existsSync(h.cancel), '外层没留作废标记');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('小助手真跑：看见作废标记（壳已退回老路自己起了安装器）就不装、不拉，回执 exit=-3', { skip: !isWin, timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-upd-cancel-'));
  try {
    const ran = path.join(dir, 'ran.txt');
    const relaunched = path.join(dir, 'relaunched.txt');
    const receipt = path.join(dir, 'receipt.json');
    const script = path.join(dir, 'relaunch.js');
    fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(relaunched)}, 'x')`);
    // 被等的进程 6 秒后退出；外层报到后（壳那边退回老路）写作废标记
    const shell = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 6000)'], { stdio: 'ignore', windowsHide: true });
    const h = gate.relaunchHelper({
      dir, waitPid: shell.pid, waitMs: 20_000, installer: CMD, installerArgs: `/c echo done> "${ran}"`,
      receipt, version: '1.0.0', relaunch: { exe: process.execPath, args: [`"${script}"`] }, powershell: PS,
    });
    assert.equal(await runHelper(h), 0);
    fs.writeFileSync(h.cancel, 'fallback');
    assert.ok(await waitFor(receipt, 30_000), '没写回执');
    assert.equal(gate.readReceipt(fs.readFileSync(receipt, 'utf8')).exit, -3);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(fs.existsSync(ran), false, '作废了还装');
    assert.equal(fs.existsSync(relaunched), false, '作废了还拉起');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// —— 更新状态：落盘的只用来展示，「有没有下载在跑」只认本进程内存 ——
const cmpVer = (a, b) => {
  const n = (s) => String(s || '').split('.').map(Number);
  const x = n(a); const y = n(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
};
const leftover = (state, facts = {}) => gate.leftoverState(state, { current: '1.0.0', compare: cmpVer, fileExists: () => true, receipt: null, now: 1_000_000_000, ...facts });

test('启动对账：上个进程留下的「下载中」一律作废，主包与扩展都是', () => {
  assert.deepEqual(leftover({ state: 'downloading', version: '1.1.0', module: 'agy', pct: 0 }), { action: 'reset', state: 'none' });
  assert.deepEqual(leftover({ state: 'downloading', version: '1.1.0', pct: 43 }), { action: 'reset', state: 'none' });
  // 认不出的状态（更新版的客户端写的、文件坏了）也不留
  assert.deepEqual(leftover({ state: 'verifying' }), { action: 'reset', state: 'none' });
  assert.deepEqual(leftover(null), { action: 'reset', state: 'none' });
  for (const state of ['none', 'error', 'failed']) assert.equal(leftover({ state }), null);
  // 没装成之后用户自己下安装包装上了：不再挂着「安装已中止」；还没装上的照留
  assert.deepEqual(leftover({ state: 'failed', attempted: '1.0.0' }), { action: 'reset', state: 'none' });
  assert.equal(leftover({ state: 'failed', attempted: '1.1.0' }), null);
});

test('启动对账：可以装 / 等空闲 / 交接中，都看安装包还在不在', () => {
  const file = 'C:/x/setup.exe';
  assert.equal(leftover({ state: 'ready', file }), null);
  assert.deepEqual(leftover({ state: 'ready', file }, { fileExists: () => false }), { action: 'reset', state: 'none' });
  assert.deepEqual(leftover({ state: 'ready' }), { action: 'reset', state: 'none' });
  for (const state of ['waiting-idle', 'handing-off']) {
    assert.deepEqual(leftover({ state, file }), { action: 'reset', state: 'ready' });
    assert.deepEqual(leftover({ state, file }, { fileExists: () => false }), { action: 'reset', state: 'none' });
  }
});

test('启动对账：安装中——版本到了算装成；回执没到先等，满 10 分钟才判没装成', () => {
  const now = 1_000_000_000;
  const st = { state: 'installing', attempted: '1.1.0', receipt: 'C:/x/receipt.json', launchedAt: now - 2 * 60_000 };
  assert.deepEqual(leftover(st, { current: '1.1.0' }), { action: 'installed' });
  assert.deepEqual(leftover(st, { receipt: { exit: 7 } }), { action: 'failed' });
  assert.deepEqual(leftover(st), { action: 'wait' });
  assert.deepEqual(leftover({ ...st, launchedAt: now - 10 * 60_000 }), { action: 'failed' });
  // 系统时间往回拨过：等多久说不准，不等
  assert.deepEqual(leftover({ ...st, launchedAt: now + 60_000 }), { action: 'failed' });
  // 旧版写的（没有 launchedAt）、没经小助手的（没有回执路径）：当场判
  assert.deepEqual(leftover({ ...st, launchedAt: undefined }), { action: 'failed' });
  assert.deepEqual(leftover({ ...st, receipt: '' }), { action: 'failed' });
  assert.deepEqual(leftover({ state: 'installing' }), { action: 'reset', state: 'none' });
});

test('判忙只看内存：光有落盘的「下载中」不算忙', () => {
  assert.equal(gate.updateBusy({ state: 'downloading' }), '');
  assert.equal(gate.updateBusy({ state: 'none' }), '');
  for (const flag of ['downloading', 'remoteBusy', 'pendingInstall', 'installLaunching', 'settling']) {
    assert.equal(gate.updateBusy({ [flag]: true, state: 'none' }), 'working', flag);
  }
  assert.equal(gate.updateBusy({ pendingInstall: {}, state: 'waiting-idle' }), 'waiting');
  assert.equal(gate.updateBusy({ pendingInstall: {}, state: 'handing-off' }), 'working');
});

test('单飞：并发两次只跑一次；抛错先收尾再放锁，之后还能再来', async () => {
  let runs = 0; let settle;
  const errors = [];
  const flight = gate.singleFlight(() => { runs++; return new Promise((resolve, reject) => { settle = { resolve, reject }; }); },
    (error) => errors.push([error.message, flight.active]));
  assert.equal(flight.active, false);
  const first = flight.start();
  assert.equal(flight.active, true);
  assert.equal(flight.start(), first);
  assert.equal(runs, 1);
  settle.reject(new Error('EPERM'));
  await assert.rejects(first, /EPERM/);
  assert.deepEqual(errors, [['EPERM', true]]);
  assert.equal(flight.active, false);
  const second = flight.start();
  settle.resolve('ok');
  assert.equal(await second, 'ok');
  assert.equal(runs, 2);
  // 同步抛的也一样
  const sync = gate.singleFlight(() => { throw new Error('boom'); });
  await assert.rejects(sync.start(), /boom/);
  assert.equal(sync.active, false);
});

// main.cjs 整份 require 要 Electron，这里把更新那几段原文取出来，放进假环境里跑一遍接线
function mainUpdater(home, { state, mods = {}, rename = fs.promises.rename, download, latest = '1.1.0', fetchVersion, setTimer = setTimeout } = {}) {
  const src = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8').replace(/\r\n/g, '\n');
  const cut = (name, re) => {
    const m = re.exec(src);
    assert.ok(m, `main.cjs 里找不到 ${name}`);
    return m[0];
  };
  const fn = (name) => cut(name, new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, 'm'));
  const top = (name) => cut(name, new RegExp(`^(?:let|const) ${name} = (?:.*;(?: *//.*)?$|[\\s\\S]*?^}\\)*;)`, 'm'));
  const calls = { downloads: 0, installs: [], logs: [], spawned: [], quits: 0 };
  const file = path.join(home, 'updates', 'state.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state));
  const env = {
    fs, path, UPDATE_STATE_PATH: file, CLIENT_HOME: home,
    // 起安装器那一段：小助手与子进程都是假的，一起就报「好了」
    updateGate: { ...gate, relaunchHelper: () => ({ file: 'helper', args: [], cancel: path.join(home, 'cancel') }), writeHelperFiles: () => {} },
    process: { platform: 'win32', pid: 1, env: {}, execPath: 'shell.exe' },
    macShell: { selfUpdates: () => true },
    app: { isPackaged: true, quit: () => { calls.quits++; } }, serverSpec: () => ({ kind: 'remote' }), stopBridge: () => {}, clearPendingInstall: () => {},
    spawn: (exe) => { calls.spawned.push(exe); return { once: (event, cb) => { if (event === 'exit') setImmediate(cb, 0); }, on: () => {}, kill: () => {} }; },
    fsp: { ...fs.promises, rename },
    setTimeout: setTimer,
    log: (line) => calls.logs.push(line),
    t: (s) => s, broadcast: () => {}, notifyUpdated: () => {}, isAttach: () => false, hostsLocalServer: () => false, publicAddr: { kind: '' },
    capabilityBase: () => 'http://relay.test/d/x', currentVersion: () => ({ version: '1.0.0' }), updateProxyFor: () => '',
    fetch: async () => ({ ok: true, json: async () => ({ version: (await fetchVersion?.()) || latest, size: 4, sha256: 'aa', modules: mods }) }),
    installedModuleIds: () => Object.keys(mods), stageModulePackage: () => {},
    installUpdate: async (opts) => { calls.installs.push(opts); return { ok: true }; },
    updateDownload: {
      fileSha256: async () => 'aa', maskUrl: (u) => u,
      downloadInstaller: async (o) => {
        calls.downloads++;
        if (download) await download(o);
        fs.writeFileSync(o.partial, 'data');
        return { total: 4, ranged: true, resumedBytes: 0, digest: 'aa', source: o.urls[0] };
      },
    },
  };
  const body = [
    fn('lazyObject'), 'let isQuitting = false;', `let updateState = JSON.parse(fs.readFileSync(UPDATE_STATE_PATH, 'utf8'));`,
    ...['remoteUpdateBusy', 'updateSettling', 'RECEIPT_POLL_MS', 'pendingInstall', 'installLaunching', 'UPDATE_WORKERS', 'UPDATE_CHUNK_BYTES', 'installReady', 'downloadFlight'].map(top),
    ...['setUpdate', 'handoffFree', 'compareVersions', 'updateBusyNow', 'reconcileInstall', 'checkUpdate', 'downloadUpdate', 'runDownloadUpdate', 'downloadModuleUpdates', 'remoteUpdate', 'launchInstallerNow'].map(fn),
    'return { reconcileInstall, checkUpdate, downloadUpdate, remoteUpdate, launchInstallerNow, state: () => updateState };',
  ].join('\n');
  return { ...new Function(...Object.keys(env), body)(...Object.values(env)), calls, onDisk: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}
async function withHome(run) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-upd-'));
  try { await run(home); } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

test('下载到一半退出：再启动时复位，本机与远程都能重新下完', () => withHome(async (home) => {
  const state = { state: 'downloading', version: '1.1.0', module: 'agy', pct: 0, received: 0, total: 9 };
  const u = mainUpdater(home, { state, mods: { agy: { file: 'agy.zip', size: 4, sha256: 'aa' } } });
  u.reconcileInstall();
  assert.equal(u.onDisk().state, 'none');
  assert.equal((await u.downloadUpdate()).state, 'ready');
  assert.equal(u.calls.downloads, 2);

  const r = mainUpdater(home, { state });
  r.reconcileInstall();
  assert.equal((await r.remoteUpdate()).status, 'downloading');
  for (let i = 0; i < 200 && !r.calls.installs.length; i++) await new Promise((done) => setTimeout(done, 5));
  assert.equal(r.calls.installs.length, 1);
}));

test('下完之后那几步抛错：状态落到 error，同一进程里能接着重试', () => withHome(async (home) => {
  let broken = true;
  const u = mainUpdater(home, {
    state: { state: 'none' },
    rename: async (...a) => { if (broken) throw new Error('EPERM: rename'); return fs.promises.rename(...a); },
  });
  await assert.rejects(u.downloadUpdate(), /EPERM/);
  assert.equal(u.onDisk().state, 'error');
  assert.match(u.onDisk().error, /EPERM/);
  broken = false;
  assert.equal((await u.downloadUpdate()).state, 'ready');
}));

test('真在下载时：再点不重下、远程回 busy、查更新不冲掉进度', () => withHome(async (home) => {
  let release; let started; let version = '1.1.0';
  const begun = new Promise((r) => { started = r; });
  const u = mainUpdater(home, { state: { state: 'none' }, fetchVersion: () => version, download: () => { started(); return new Promise((r) => { release = r; }); } });
  const first = u.downloadUpdate();
  await begun;
  assert.equal((await u.downloadUpdate()).state, 'downloading');
  assert.equal((await u.remoteUpdate()).status, 'busy');
  // 清单一时回退到装着的这一版：查出来「没有新版」，进度照留
  version = '1.0.0';
  assert.equal((await u.checkUpdate()).available, false);
  assert.equal(u.state().state, 'downloading');
  assert.equal(u.onDisk().version, '1.1.0');
  release();
  assert.equal((await first).state, 'ready');
  assert.equal(u.calls.downloads, 1);
}));

test('还在查版本时就算「下载中」：设置页按状态判成败，不能读到上一次的 none / error / failed', () => withHome(async (home) => {
  for (const before of [{ state: 'none' }, { state: 'error', error: '断网', version: '1.1.0' }, { state: 'failed', error: '被占用', attempted: '1.1.0' }]) {
    let answer;
    const u = mainUpdater(home, { state: before, fetchVersion: () => new Promise((r) => { answer = r; }) });
    const first = u.downloadUpdate();
    assert.equal(u.state().state, 'downloading', before.state);
    assert.equal(u.state().error, undefined);
    assert.equal((await u.downloadUpdate()).state, 'downloading', before.state);
    while (!answer) await new Promise(setImmediate);
    answer('1.1.0');
    assert.equal((await first).state, 'ready');
    assert.equal(u.calls.downloads, 1);
    fs.rmSync(path.join(home, 'updates'), { recursive: true });
  }
}));

test('版本没查成或没有新版：不留在「下载中」，上次安装失败的说明与已下好的包都还在', () => withHome(async (home) => {
  const file = path.join(home, 'setup.exe');
  fs.writeFileSync(file, 'x');
  const offline = () => { throw new Error('offline'); };
  for (const before of [{ state: 'none' }, { state: 'failed', error: '被占用', attempted: '1.1.0' }, { state: 'ready', version: '1.1.0', file }]) {
    const u = mainUpdater(home, { state: before, fetchVersion: offline });
    const run = u.downloadUpdate();
    // 已下好的包随时可装，重查期间不把它藏起来
    assert.equal(u.state().state, before.state === 'ready' ? 'ready' : 'downloading');
    await assert.rejects(run, /offline/);
    const { updatedAt: _at, ...left } = u.onDisk();
    assert.deepEqual(left, before);
  }
  const same = mainUpdater(home, { state: { state: 'none' }, latest: '1.0.0' });
  assert.equal((await same.downloadUpdate()).state, 'none');
}));

test('远程更新查版本的工夫里本机点了下载：回 busy，不再排一次安装', () => withHome(async (home) => {
  const answers = [];
  const u = mainUpdater(home, { state: { state: 'none' }, fetchVersion: () => new Promise((r) => { answers.push(r); }) });
  const remote = u.remoteUpdate();
  const local = u.downloadUpdate();
  while (answers.length < 2) await new Promise(setImmediate);
  answers[0]('1.1.0');
  assert.equal((await remote).status, 'busy');
  answers[1]('1.1.0');
  assert.equal((await local).state, 'ready');
  assert.equal(u.calls.downloads, 1);
  assert.equal(u.calls.installs.length, 0);
}));

test('安装包下好后被清掉：远程更新重新下，不拿着不存在的包去装', () => withHome(async (home) => {
  const file = path.join(home, 'gone.exe');
  fs.writeFileSync(file, 'x');
  const u = mainUpdater(home, { state: { state: 'ready', version: '1.1.0', file } });
  u.reconcileInstall();
  assert.equal(u.onDisk().state, 'ready');
  fs.rmSync(file);
  await u.remoteUpdate();
  for (let i = 0; i < 200 && !u.calls.installs.length; i++) await new Promise((done) => setTimeout(done, 5));
  assert.equal(u.calls.downloads, 1);
  assert.equal(u.calls.installs.length, 1);
}));

test('安装器还在跑时壳又被打开：保持「安装中」并挡住下载，回执到了再判', () => withHome(async (home) => {
  const receipt = path.join(home, 'receipt.json');
  const timers = [];
  const u = mainUpdater(home, {
    state: { state: 'installing', version: '1.1.0', attempted: '1.1.0', receipt, launchedAt: Date.now() - 1000 },
    setTimer: (cb) => { timers.push(cb); },
  });
  u.reconcileInstall();
  assert.equal(u.state().state, 'installing');
  assert.equal((await u.downloadUpdate()).state, 'installing');
  assert.equal((await u.remoteUpdate()).status, 'busy');
  timers.shift()();
  assert.equal(u.state().state, 'installing');
  fs.writeFileSync(receipt, '{"exit":7,"version":"1.1.0"}');
  timers.shift()();
  assert.equal(u.onDisk().state, 'failed');
  assert.equal(timers.length, 0);
  assert.equal(u.calls.downloads, 0);
  assert.equal((await u.downloadUpdate()).state, 'ready');
}));

test('起安装器时写下的状态，下次启动认得出安装器可能还在跑', () => withHome(async (home) => {
  const file = path.join(home, 'setup.exe');
  fs.writeFileSync(file, 'x');
  // 800 / 450 毫秒的等待直接过，25 秒的超时不触发
  const u = mainUpdater(home, { state: { state: 'ready', version: '1.1.0', file }, setTimer: (cb, ms) => { if (ms < 1000) setImmediate(cb); } });
  const from = Date.now();
  assert.deepEqual(await u.launchInstallerNow({}, {}, (reason) => ({ ok: false, error: reason })), { ok: true });
  await new Promise(setImmediate);
  assert.equal(u.calls.quits, 1);
  assert.deepEqual(u.calls.spawned, ['helper']);
  const st = u.onDisk();
  assert.equal(st.state, 'installing');
  assert.equal(st.attempted, '1.1.0');
  assert.ok(st.launchedAt >= from && st.launchedAt <= Date.now());
  const timers = [];
  const next = mainUpdater(home, { state: st, setTimer: (cb) => { timers.push(cb); } });
  next.reconcileInstall();
  assert.equal(next.state().state, 'installing');
  assert.equal(timers.length, 1);
}));
