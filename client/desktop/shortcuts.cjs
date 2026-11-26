'use strict';

// 全局快捷键的纯逻辑：动作表、accelerator 规范化与校验、用户配置合并、重复绑定检测。
//
// 为什么要有这一层：全局热键**必然**跟别的软件打架（PowerToys Run 占 Alt+Space、
// 截图工具占 Ctrl+Alt+A），而且同一台机器上可能同时跑着主机台壳与 bridge-client 壳，
// 两个进程抢同一组键——后启动的那个会全军覆没。所以键位必须可改，且「改成什么样」
// 的判定要能单测：主进程只管注册与动作路由。
//
// 本文件不 require electron，可直接 node --test。
//
// 动作 / 分组的 label、hint 保持中文（它们是字典键）：主进程 shortcutsPublicState() 下发前按当前语言翻译。

const { t } = require('./i18n.cjs');

// 修饰键别名 → Electron 规范写法。
const MODIFIER_ALIASES = new Map(Object.entries({
  ctrl: 'Control', control: 'Control',
  cmd: 'Command', command: 'Command',
  cmdorctrl: 'CommandOrControl', commandorcontrol: 'CommandOrControl',
  alt: 'Alt', option: 'Alt', altgr: 'AltGr',
  shift: 'Shift',
  super: 'Super', meta: 'Super', win: 'Super',
}));

// 输出顺序固定：这样「Alt+Ctrl+K」与「Ctrl+Alt+K」归一后是同一个字符串，能比出重复。
const MODIFIER_ORDER = ['CommandOrControl', 'Command', 'Control', 'AltGr', 'Alt', 'Shift', 'Super'];

// 主键别名（大小写不敏感）→ Electron key name。
const KEY_ALIASES = new Map(Object.entries({
  enter: 'Return', return: 'Return',
  esc: 'Escape', escape: 'Escape',
  space: 'Space', spacebar: 'Space',
  tab: 'Tab', backspace: 'Backspace',
  del: 'Delete', delete: 'Delete', ins: 'Insert', insert: 'Insert',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right',
  home: 'Home', end: 'End',
  pageup: 'PageUp', pagedown: 'PageDown',
  plus: 'Plus', '+': 'Plus',
  printscreen: 'PrintScreen', capslock: 'Capslock', numlock: 'Numlock',
}));

const PUNCTUATION = new Set(['-', '=', '[', ']', '\\', ';', "'", ',', '.', '/', '`']);

const GROUPS = Object.freeze([
  { id: 'ask', label: '呼出' },
  { id: 'nav', label: '导航' },
  { id: 'safety', label: '急停' },
]);

// 有序：设置页按这个顺序显示。danger=改坏了会让安全网失效，设置页要额外提示。
// default 是 Windows / Linux 的默认键；macOS 另有 defaultMac（缺省就沿用 default）。
// macOS 的全局热键要避开：系统占着的（⌘Space 聚焦搜索、⌃Space / ⌃⌥Space 切输入法、⌥⌘Space、⌃⌘Space 表情、⌥⌘Esc 强制退出、
// ⌘Tab、⌘⇧3/4/5 截屏、F11 / F12 默认被「显示桌面 / 调度中心」或媒体键占着）和常见应用的 ⌥⌘+字母（浏览器的 ⌥⌘B 书签管理器、⌥⌘I 开发者工具……）。
// 能稳妥让的是 ⌃⌥+字母（应用几乎不用）和 ⌃⌥⌘+字母（三个修饰键，误触与撞车都极少）。
const ACTIONS = Object.freeze([
  {
    id: 'quick-ask', group: 'ask', label: '快速提问',
    hint: '任意时刻呼出输入条，打完直接进会话；回答就地浮出',
    // 不用 Ctrl+Alt+Space：2026-07-27 在本机实测被某个常驻程序占着（register 直接回
    // false）。Ctrl+Alt+A 同样不可用——那是 QQ 的截图键。整个 Ctrl+Alt+字母 段在装了
    // QQ/微信/华硕 Armoury 的机器上是雷区，别往那儿放默认值。
    default: 'CommandOrControl+Shift+Space',
  },
  {
    id: 'toggle-window', group: 'nav', label: '显示 / 隐藏主窗',
    hint: '再按一次收回托盘',
    default: 'CommandOrControl+Alt+B',
    defaultMac: 'Control+Alt+B',
  },
  {
    id: 'focus-pending', group: 'nav', label: '跳到在等你回答的那一轮',
    hint: '多个在等时逐个轮换；没有在等的就只亮出主窗',
    default: 'CommandOrControl+Alt+Q',
    defaultMac: 'Control+Alt+Q',
  },
  {
    id: 'new-session', group: 'nav', label: '新建会话',
    hint: '亮出主窗并开一轮新的',
    default: 'CommandOrControl+Alt+N',
    defaultMac: 'Control+Alt+N',
  },
  {
    id: 'stop-local-pc', group: 'safety', label: '本机 Agent 急停',
    hint: 'agent 正抢着鼠标时也能切断它的桌面能力',
    default: 'CommandOrControl+Alt+Shift+F11', danger: true,
    // 左手一把按得住：⌃⌥⌘ 加一个字母键（S = Stop）
    defaultMac: 'Control+Alt+Command+S',
  },
  {
    id: 'stop-remote-control', group: 'safety', label: '远程被控急停',
    hint: '切断主机对本机的远程操作',
    default: 'CommandOrControl+Alt+Shift+F12', danger: true,
    defaultMac: 'Control+Alt+Command+R',
  },
]);

const ACTION_BY_ID = new Map(ACTIONS.map((action) => [action.id, action]));

/** 这个平台上这个动作的出厂键位。 */
const defaultFor = (action, platform = process.platform) => {
  const raw = (platform === 'darwin' && action.defaultMac) || action.default;
  return normalize(raw) || raw;   // 与用户配置同一种写法，比较与回显才不会因修饰键顺序不同而对不上
};

// "Ctrl++" 里末尾那个 + 是主键本身，不是分隔符——不能直接 split('+')。
function splitAccelerator(raw) {
  const parts = [];
  let cur = '';
  for (const ch of raw) {
    if (ch !== '+') { cur += ch; continue; }
    if (cur) { parts.push(cur); cur = ''; }
    else parts.push('+');
  }
  if (cur) parts.push(cur);
  return parts;
}

function normalizeKey(token) {
  const low = token.toLowerCase();
  if (KEY_ALIASES.has(low)) return KEY_ALIASES.get(low);
  if (/^f([1-9]|1\d|2[0-4])$/.test(low)) return 'F' + low.slice(1);
  if (/^[a-z0-9]$/.test(low)) return low.toUpperCase();
  if (/^num[0-9]$/.test(low)) return 'num' + low.slice(3);
  if (low === 'numdec' || low === 'numadd' || low === 'numsub' || low === 'nummult' || low === 'numdiv') return low;
  if (token.length === 1 && PUNCTUATION.has(token)) return token;
  return '';
}

/**
 * 规范化一个 accelerator。非法返回 ''（调用方据此退回默认值并把原值显示出来）。
 * 非法包括：认不出的键名、两个主键、重复修饰键、以及**没有修饰键**——
 * 后者不是洁癖：注册一个裸键会把它从整个系统里抢走，连打字都打不出那个字母。
 * F13~F24 例外，它们本来就没有字符语义。
 */
function normalize(input) {
  const raw = String(input == null ? '' : input).trim();
  if (!raw) return '';
  const parts = splitAccelerator(raw);
  if (!parts.length) return '';
  const mods = new Set();
  let key = '';
  for (const part of parts) {
    const token = part.trim();
    if (!token) return '';
    const mod = MODIFIER_ALIASES.get(token.toLowerCase());
    if (mod) {
      if (mods.has(mod)) return '';
      mods.add(mod);
      continue;
    }
    if (key) return '';
    key = normalizeKey(token);
    if (!key) return '';
  }
  if (!key) return '';
  if (!mods.size && !/^F(1[3-9]|2[0-4])$/.test(key)) return '';
  return [...MODIFIER_ORDER.filter((m) => mods.has(m)), key].join('+');
}

/**
 * 冲突比对用的 key：Windows/Linux 上 CommandOrControl 与 Control 是同一个物理键，
 * 归一后才能发现「默认值写 CommandOrControl、用户改成 Ctrl」其实撞在一起。
 */
function conflictKey(accelerator, platform = process.platform) {
  const accel = normalize(accelerator);
  if (!accel) return '';
  return platform === 'darwin'
    ? foldForMac(accel)
    : accel.replace(/\bCommandOrControl\b/, 'Control');
}

// macOS 上 CommandOrControl、Super（Meta）都是 ⌘，AltGr 就是 ⌥（Mac 键盘没有 AltGr）：同一个物理键的几种写法收成一种。
// 修饰键重新按固定顺序排，不然「Alt+Super+K」与「Command+Alt+K」收完仍是两个字符串。
const MAC_MODIFIER_FOLD = { CommandOrControl: 'Command', Super: 'Command', AltGr: 'Alt' };
function foldForMac(accel) {
  const parts = splitAccelerator(accel);
  const key = parts.pop();
  const mods = new Set(parts.map((m) => MAC_MODIFIER_FOLD[m] || m));
  return [...MODIFIER_ORDER.filter((m) => mods.has(m)), key].join('+');
}

/** 交给系统注册的写法：macOS 上收成 Command / Control / Alt / Shift 四种修饰键，不把 AltGr、Super 这类只在别的系统才有的写法递给它；其它平台原样。 */
function osAccelerator(accelerator, platform = process.platform) {
  if (platform !== 'darwin') return accelerator;
  const accel = normalize(accelerator);
  return accel ? foldForMac(accel) : accelerator;
}

/**
 * 用户配置 + 默认表 → 可直接注册的清单。
 *
 * 每一项：{ id, group, label, hint, danger?, accelerator, enabled, isDefault,
 *          invalid, duplicate }
 * - `enabled:false`（配置里显式存了空串）= 用户主动关掉这一条，不注册；
 * - `invalid` 非空 = 配置里那个值认不出来，已退回默认值，原值留着给设置页显示
 *   （配置文件被手改坏时不该让整条热键静默消失）。
 */
function resolve(saved, platform = process.platform) {
  const raw = saved && typeof saved === 'object' ? saved : {};
  const items = ACTIONS.map((action) => {
    const has = Object.prototype.hasOwnProperty.call(raw, action.id);
    const fallback = defaultFor(action, platform);
    const value = has ? raw[action.id] : fallback;
    if (has && (value === '' || value === null)) {
      return { ...action, default: fallback, accelerator: '', enabled: false, isDefault: false, invalid: '' };
    }
    const accel = normalize(value);
    const resolved = accel || normalize(fallback);
    return {
      ...action,
      default: fallback,
      accelerator: resolved,
      enabled: true,
      isDefault: conflictKey(resolved, platform) === conflictKey(fallback, platform),
      invalid: accel ? '' : String(value == null ? '' : value),
    };
  });

  // 同一个键绑了两个动作：后注册的那个必然拿不到，与其让它静默失踪，先在这里点名。
  const byKey = new Map();
  for (const item of items) {
    if (!item.enabled) continue;
    const key = conflictKey(item.accelerator, platform);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(item.id);
  }
  const duplicates = [...byKey.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([key, ids]) => ({ key, ids }));
  const dupIds = new Set(duplicates.flatMap((d) => d.ids));

  return { items: items.map((item) => ({ ...item, duplicate: dupIds.has(item.id) })), duplicates };
}

/**
 * 设置页改一条键位 → 新的待存配置。
 * accelerator 传 '' = 关掉这一条；传 null/undefined = 恢复默认（从配置里删掉，
 * 这样将来改默认值时用户能自动跟上）。
 */
function patch(saved, id, accelerator, platform = process.platform) {
  const action = ACTION_BY_ID.get(String(id || ''));
  if (!action) return { ok: false, error: t('没有这个动作：{id}', { id: String(id) }) };
  const next = { ...(saved && typeof saved === 'object' ? saved : {}) };
  const fallback = defaultFor(action, platform);
  if (accelerator == null) { delete next[action.id]; return { ok: true, saved: next, accelerator: fallback }; }
  const wanted = String(accelerator);
  if (!wanted.trim()) { next[action.id] = ''; return { ok: true, saved: next, accelerator: '' }; }
  const accel = normalize(wanted);
  if (!accel) return { ok: false, error: t('认不出这个组合键（至少要带一个 Ctrl / Alt / Shift）') };
  // 与默认值等价就别存了，保持配置文件干净。
  if (conflictKey(accel, platform) === conflictKey(fallback, platform)) delete next[action.id];
  else next[action.id] = accel;
  return { ok: true, saved: next, accelerator: accel };
}

// 给人看的写法：Windows / Linux 是 Ctrl+Alt+K；macOS 按系统惯例用符号并按 ⌃⌥⇧⌘ 的顺序排，如 ⌃⌥⌘S
function display(accelerator, platform = process.platform) {
  if (platform !== 'darwin') {
    return String(accelerator || '')
      .replace(/\bCommandOrControl\b/g, 'Ctrl')
      .replace(/\bControl\b/g, 'Ctrl')
      .replace(/\bCommand\b/g, 'Cmd');
  }
  const accel = normalize(accelerator);
  if (!accel) return String(accelerator || '');
  const parts = splitAccelerator(accel);
  const key = parts.pop();
  const mods = new Set(parts.map((m) => (m === 'CommandOrControl' ? 'Command' : m)));
  const glyphs = [['Control', '⌃'], ['Alt', '⌥'], ['AltGr', '⌥'], ['Shift', '⇧'], ['Command', '⌘'], ['Super', '⌘']];
  return glyphs.filter(([m]) => mods.has(m)).map(([, g]) => g).join('') + (key === 'Plus' ? '+' : key);
}

module.exports = Object.freeze({
  ACTIONS,
  defaultFor,
  display,
  GROUPS,
  normalize,
  conflictKey,
  osAccelerator,
  resolve,
  patch,
  splitAccelerator,
});
