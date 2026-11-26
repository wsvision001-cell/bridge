'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const shortcuts = require('./shortcuts.cjs');

const { normalize, conflictKey, resolve, patch, splitAccelerator, ACTIONS } = shortcuts;

test('normalize：修饰键顺序与别名归一，写法不同的同一个键归到同一个字符串', () => {
  assert.equal(normalize('ctrl+alt+k'), 'Control+Alt+K');
  assert.equal(normalize('Alt+Ctrl+K'), 'Control+Alt+K');
  assert.equal(normalize('CmdOrCtrl+Alt+Space'), 'CommandOrControl+Alt+Space');
  assert.equal(normalize('  shift + control + f11 '), 'Control+Shift+F11');
  assert.equal(normalize('win+alt+enter'), 'Alt+Super+Return');
});

test('normalize：裸键一律拒绝——注册它等于把那个键从整个系统抢走', () => {
  assert.equal(normalize('K'), '');
  assert.equal(normalize('Space'), '');
  assert.equal(normalize('F5'), '');
  // F13~F24 没有字符语义，单独用是合理的
  assert.equal(normalize('F13'), 'F13');
  assert.equal(normalize('f24'), 'F24');
});

test('normalize：拒绝残缺与畸形输入', () => {
  assert.equal(normalize(''), '');
  assert.equal(normalize(null), '');
  assert.equal(normalize(undefined), '');
  assert.equal(normalize('Ctrl'), '', '只有修饰键没有主键');
  assert.equal(normalize('Ctrl+A+B'), '', '两个主键');
  assert.equal(normalize('Ctrl+Ctrl+A'), '', '重复修饰键');
  assert.equal(normalize('Ctrl+Nope'), '', '认不出的键名');
  assert.equal(normalize('Ctrl+F25'), '', '越界的功能键');
  assert.equal(normalize('Ctrl+ +A'), '', '空 token');
});

test('splitAccelerator：末尾的 + 是主键本身而不是分隔符', () => {
  assert.deepEqual(splitAccelerator('Ctrl++'), ['Ctrl', '+']);
  assert.deepEqual(splitAccelerator('Ctrl+Alt+K'), ['Ctrl', 'Alt', 'K']);
  assert.equal(normalize('Ctrl++'), 'Control+Plus');
});

test('conflictKey：Windows 上 CommandOrControl 与 Control 是同一个物理键', () => {
  assert.equal(conflictKey('CmdOrCtrl+Alt+K', 'win32'), conflictKey('Ctrl+Alt+K', 'win32'));
  assert.equal(conflictKey('CmdOrCtrl+Alt+K', 'darwin'), conflictKey('Command+Alt+K', 'darwin'));
  assert.notEqual(conflictKey('Ctrl+Alt+K', 'darwin'), conflictKey('Command+Alt+K', 'darwin'));
  assert.equal(conflictKey('garbage', 'win32'), '');
});

test('conflictKey：macOS 上 CommandOrControl / Super / Meta / Cmd 都是 Command，AltGr 就是 Alt，修饰键顺序无关', () => {
  const same = ['Command+Alt+K', 'CmdOrCtrl+Alt+K', 'Super+Alt+K', 'Meta+Option+K', 'Alt+Cmd+K', 'AltGr+Super+K', 'Alt+CommandOrControl+K'];
  for (const a of same) assert.equal(conflictKey(a, 'darwin'), 'Command+Alt+K', a);
  assert.equal(conflictKey('Command+Super+K', 'darwin'), 'Command+K', '两个都是 ⌘，收成一个');
  assert.equal(conflictKey('Ctrl+Alt+K', 'darwin'), 'Control+Alt+K', 'Control 仍是 Control');
  assert.notEqual(conflictKey('Ctrl+Alt+K', 'darwin'), conflictKey('Cmd+Alt+K', 'darwin'));
  // Windows 的 Super 是 Win 键、不等于 Command：口径不变
  assert.notEqual(conflictKey('Super+Alt+K', 'win32'), conflictKey('Command+Alt+K', 'win32'));
  assert.equal(conflictKey('Super+Alt+K', 'win32'), 'Alt+Super+K');
  assert.equal(conflictKey('garbage', 'darwin'), '');
});

test('conflictKey：macOS 上 Super 与 Command 撞键会被 resolve 点名', () => {
  const r = resolve({ 'quick-ask': 'Super+Alt+9', 'toggle-window': 'Command+Alt+9' }, 'darwin');
  assert.ok(r.duplicates.some((d) => d.ids.includes('quick-ask') && d.ids.includes('toggle-window')));
});

test('osAccelerator：macOS 交给系统的只有 Command / Control / Alt / Shift，其它平台原样', () => {
  const { osAccelerator } = shortcuts;
  assert.equal(osAccelerator('CommandOrControl+Shift+Space', 'darwin'), 'Command+Shift+Space');
  assert.equal(osAccelerator('AltGr+Super+K', 'darwin'), 'Command+Alt+K');
  assert.equal(osAccelerator('Control+Alt+Command+S', 'darwin'), 'Command+Control+Alt+S');
  assert.equal(osAccelerator('CommandOrControl+Shift+Space', 'win32'), 'CommandOrControl+Shift+Space');
  assert.equal(osAccelerator('Super+K', 'linux'), 'Super+K');
  for (const item of resolve({}, 'darwin').items) {
    if (!item.accelerator) continue;
    assert.match(osAccelerator(item.accelerator, 'darwin'), /^(?:(?:Command|Control|Alt|Shift)\+)+[^+]+$|^(?:(?:Command|Control|Alt|Shift)\+)+\+$/, item.id);
  }
});

test('resolve：空配置 = 全部默认值，且默认值之间不许自相冲突', () => {
  const { items, duplicates } = resolve({}, 'win32');
  assert.equal(items.length, ACTIONS.length);
  assert.deepEqual(duplicates, [], '出厂默认键位互相撞车属于低级错误');
  for (const item of items) {
    assert.ok(item.accelerator, `${item.id} 应有键位`);
    assert.equal(item.enabled, true);
    assert.equal(item.isDefault, true);
    assert.equal(item.invalid, '');
    assert.equal(item.duplicate, false);
  }
  // 急停键仍是原来那两个组合（既有用户的肌肉记忆不能被这次重构改掉）
  const byId = new Map(items.map((i) => [i.id, i.accelerator]));
  assert.equal(byId.get('stop-local-pc'), 'CommandOrControl+Alt+Shift+F11');
  assert.equal(byId.get('stop-remote-control'), 'CommandOrControl+Alt+Shift+F12');
});

test('resolve：用户改键生效，且 isDefault 随之翻转', () => {
  const { items } = resolve({ 'quick-ask': 'alt+shift+space' }, 'win32');
  const quick = items.find((i) => i.id === 'quick-ask');
  assert.equal(quick.accelerator, 'Alt+Shift+Space');
  assert.equal(quick.isDefault, false);
  assert.equal(quick.invalid, '');
});

test('resolve：显式空串 = 用户主动关掉这一条', () => {
  const { items } = resolve({ 'new-session': '' }, 'win32');
  const item = items.find((i) => i.id === 'new-session');
  assert.equal(item.enabled, false);
  assert.equal(item.accelerator, '');
});

test('resolve：配置被手改坏 → 退回默认值并留下原值，不让整条热键静默消失', () => {
  const { items } = resolve({ 'toggle-window': 'Ctrl+Nope' }, 'win32');
  const item = items.find((i) => i.id === 'toggle-window');
  assert.equal(item.accelerator, normalize('CommandOrControl+Alt+B'));
  assert.equal(item.enabled, true);
  assert.equal(item.invalid, 'Ctrl+Nope');
});

test('resolve：重复绑定被点名（后注册的那个本来会静默失踪）', () => {
  const { items, duplicates } = resolve({
    'quick-ask': 'Ctrl+Alt+B',        // 撞上 toggle-window 的默认值
  }, 'win32');
  assert.equal(duplicates.length, 1);
  assert.deepEqual(new Set(duplicates[0].ids), new Set(['quick-ask', 'toggle-window']));
  assert.equal(items.find((i) => i.id === 'quick-ask').duplicate, true);
  assert.equal(items.find((i) => i.id === 'toggle-window').duplicate, true);
  assert.equal(items.find((i) => i.id === 'new-session').duplicate, false);
});

test('resolve：关掉的那条不参与冲突判定', () => {
  const { duplicates } = resolve({ 'quick-ask': 'Ctrl+Alt+B', 'toggle-window': '' }, 'win32');
  assert.deepEqual(duplicates, []);
});

test('patch：改键落进配置，与默认等价时反而删掉（将来改默认值用户能跟上）', () => {
  const a = patch({}, 'quick-ask', 'alt+shift+space', 'win32');
  assert.equal(a.ok, true);
  assert.equal(a.saved['quick-ask'], 'Alt+Shift+Space');
  assert.equal(a.accelerator, 'Alt+Shift+Space');

  // 从动作表现取默认值，别写死——默认键位会因为实测被别的程序占用而调整。
  const fallback = ACTIONS.find((x) => x.id === 'quick-ask').default;
  const b = patch(a.saved, 'quick-ask', fallback.replace('CommandOrControl', 'Ctrl'), 'win32');
  assert.equal(b.ok, true);
  assert.equal('quick-ask' in b.saved, false, '与默认值等价 → 不留在配置里');
});

test('patch：空串关掉、null 恢复默认、非法值被挡在门外', () => {
  const off = patch({}, 'new-session', '', 'win32');
  assert.equal(off.ok, true);
  assert.equal(off.saved['new-session'], '');

  const back = patch(off.saved, 'new-session', null, 'win32');
  assert.equal(back.ok, true);
  assert.equal('new-session' in back.saved, false);

  const bad = patch({}, 'new-session', 'K', 'win32');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Ctrl/);

  const nope = patch({}, 'not-an-action', 'Ctrl+Alt+K', 'win32');
  assert.equal(nope.ok, false);
});

test('patch：不改动传入的配置对象（调用方还要用它兜底）', () => {
  const saved = { 'quick-ask': 'Alt+Shift+Space' };
  const frozen = { ...saved };
  patch(saved, 'quick-ask', 'Ctrl+Alt+J', 'win32');
  assert.deepEqual(saved, frozen);
});

// —— macOS 默认键位 ——

// macOS 上被系统或常见应用占着的全局组合（归一后的写法）。默认键位一个都不许落进来：
// 注册失败时全局热键会静默失效，急停键尤其不能这样。
const MAC_RESERVED = [
  'Command+Space',                 // 聚焦搜索
  'Control+Space', 'Control+Alt+Space', // 切换输入法
  'Alt+Command+Space',             // 访达搜索
  'Command+Control+Space',         // 表情与符号
  'Alt+Command+Escape',            // 强制退出
  'Command+Tab', 'Command+Shift+Tab', 'Command+Backquote',
  'Command+Shift+3', 'Command+Shift+4', 'Command+Shift+5',
  'Control+Command+Q',             // 锁屏
  'Alt+Command+B', 'Alt+Command+I', 'Alt+Command+N', 'Alt+Command+Q', // 浏览器 / 常见应用的 ⌥⌘+字母
];

test('macOS 默认键位：避开系统与常见应用占用的组合，彼此不撞，不依赖 F11 / F12', () => {
  const { items, duplicates } = resolve({}, 'darwin');
  assert.deepEqual(duplicates, []);
  const reserved = new Set(MAC_RESERVED.map((k) => conflictKey(k, 'darwin')));
  for (const item of items) {
    const key = conflictKey(item.accelerator, 'darwin');
    assert.ok(!reserved.has(key), `${item.id} 的默认键 ${item.accelerator} 与系统 / 应用占用的组合冲突`);
    assert.ok(!/F(11|12)$/.test(item.accelerator), `${item.id} 不该默认用 F11 / F12（macOS 上被显示桌面 / 媒体键占着）`);
    assert.ok(item.isDefault && item.default === item.accelerator);
  }
});

test('macOS 急停键：⌃⌥⌘ 三个修饰键加字母，两条急停键都有且不与别的动作重复', () => {
  const byId = Object.fromEntries(resolve({}, 'darwin').items.map((i) => [i.id, i]));
  assert.equal(byId['stop-local-pc'].accelerator, 'Command+Control+Alt+S');
  assert.equal(byId['stop-remote-control'].accelerator, 'Command+Control+Alt+R');
  for (const id of ['stop-local-pc', 'stop-remote-control']) {
    assert.ok(byId[id].enabled && !byId[id].invalid && !byId[id].duplicate);
    assert.ok(byId[id].danger, '急停键保持 danger 标记，设置页要额外提示');
  }
});

test('Windows 默认键位逐条不变', () => {
  const got = Object.fromEntries(resolve({}, 'win32').items.map((i) => [i.id, i.accelerator]));
  assert.deepEqual(got, {
    'quick-ask': 'CommandOrControl+Shift+Space',
    'toggle-window': 'CommandOrControl+Alt+B',
    'focus-pending': 'CommandOrControl+Alt+Q',
    'new-session': 'CommandOrControl+Alt+N',
    'stop-local-pc': 'CommandOrControl+Alt+Shift+F11',
    'stop-remote-control': 'CommandOrControl+Alt+Shift+F12',
  });
});

test('patch：「恢复默认」与「与默认等价就不存」按各平台自己的默认值算', () => {
  const mac = patch({ 'stop-local-pc': 'Control+Alt+Shift+K' }, 'stop-local-pc', null, 'darwin');
  assert.equal(mac.accelerator, 'Command+Control+Alt+S');
  assert.ok(!('stop-local-pc' in mac.saved));
  const same = patch({}, 'stop-local-pc', 'Ctrl+Alt+Cmd+S', 'darwin');
  assert.deepEqual(same.saved, {}, '与 macOS 默认等价，配置里不留');
  const win = patch({}, 'stop-local-pc', null, 'win32');
  assert.equal(win.accelerator, 'CommandOrControl+Alt+Shift+F11');
});

test('用户存过的键位在 macOS 上照用，不被新默认值覆盖', () => {
  const { items } = resolve({ 'toggle-window': 'CommandOrControl+Alt+B' }, 'darwin');
  const item = items.find((i) => i.id === 'toggle-window');
  assert.equal(item.accelerator, 'CommandOrControl+Alt+B');
  assert.equal(item.isDefault, false);
});

test('display：Windows 写 Ctrl+Alt+K；macOS 用 ⌃⌥⇧⌘ 符号并按系统顺序排', () => {
  assert.equal(shortcuts.display('CommandOrControl+Shift+Space', 'win32'), 'Ctrl+Shift+Space');
  assert.equal(shortcuts.display('Command+Control+Alt+S', 'win32'), 'Cmd+Ctrl+Alt+S');
  assert.equal(shortcuts.display('CommandOrControl+Shift+Space', 'darwin'), '⇧⌘Space');
  assert.equal(shortcuts.display('Command+Control+Alt+S', 'darwin'), '⌃⌥⌘S');
  assert.equal(shortcuts.display('Control+Alt+Shift+F11', 'darwin'), '⌃⌥⇧F11');
  assert.equal(shortcuts.display('', 'darwin'), '');
});
