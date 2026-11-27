// 号池注册表：DATA_ROOT/codex/accounts.json。一个账号 = 一个 CODEX_HOME = 一个 app-server 进程。
// 凭据只在各自 home 的 auth.json 里，这里不存、不抄（同一号的 auth.json 复制到两个 home 会互相作废 refresh token）。
// 本机账号 local（home = CODEX_HOME 或 ~/.codex，与 Codex 桌面版共用）恒在：不能删、不能登出（会把桌面版登出），只能停用 / 取消共享。

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DATA_ROOT } from '@bridge/core/runtime/paths.mjs';
import { readGuarded, writeGuarded } from './guarded-json.mjs';

export const LOCAL_ID = 'local';
export const STRATEGIES = Object.freeze(['smart', 'fill', 'primary']);
export const KINDS = Object.freeze(['local', 'chatgpt', 'apikey']);

const DEFAULT_SETTINGS = Object.freeze({
  idleStopMinutes: 60,   // 非本机号空闲多久停进程（0 = 不停）
  memberMaxRuns: 1,      // 成员每人同时最多几轮
  goalsEnabled: false,   // 目标（无人时自己续跑、耗额度）：只给管理员，默认关
});

let registryFile = path.join(DATA_ROOT, 'codex', 'accounts.json');
let cache = null;
const listeners = new Set();

/** 测试用：换注册表文件并清缓存。 */
export function _setRegistryFileForTest(file) { registryFile = file; cache = null; broken = false; }
export function registryDir() { return path.dirname(registryFile); }

function blank() {
  return { v: 1, accounts: [], activeId: LOCAL_ID, router: { enabled: false, strategy: 'smart', seamless: true }, settings: { ...DEFAULT_SETTINGS } };
}

function localEntry() {
  return { id: LOCAL_ID, label: '本机账号', kind: 'local', shared: false, disabled: false, addedAt: Date.now() };
}

function normalize(raw) {
  const reg = blank();
  if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.accounts)) reg.accounts = raw.accounts.filter((a) => a && typeof a.id === 'string' && a.id);
    if (typeof raw.activeId === 'string') reg.activeId = raw.activeId;
    if (raw.router && typeof raw.router === 'object') {
      reg.router.enabled = raw.router.enabled === true;
      reg.router.strategy = STRATEGIES.includes(raw.router.strategy) ? raw.router.strategy : 'smart';
      reg.router.seamless = raw.router.seamless !== false;
    }
    if (raw.settings && typeof raw.settings === 'object') reg.settings = { ...DEFAULT_SETTINGS, ...raw.settings };
  }
  if (!reg.accounts.some((a) => a.id === LOCAL_ID)) reg.accounts.unshift(localEntry());
  if (!reg.accounts.some((a) => a.id === reg.activeId)) reg.activeId = LOCAL_ID;
  return reg;
}

let broken = false;
function load() {
  if (!cache) {
    const r = readGuarded(registryFile);
    broken = r.broken;
    cache = normalize(r.data);
  }
  return cache;
}

/** 注册表文件在、却读不出来（连备份也坏了）：这时不写盘，启动清理之类按「不知道有哪些号」处理、一律不做。 */
export function registryBroken() { load(); return broken; }

function save(why) {
  if (broken) {
    console.error('[codex] 号池注册表读不出来，这次改动只在内存里、没写盘（修好 accounts.json 后重启）');
  } else {
    try { mkdirSync(path.dirname(registryFile), { recursive: true }); } catch {}
    writeGuarded(registryFile, cache, 2);
  }
  for (const fn of listeners) { try { fn(why); } catch {} }
}

/** 注册表变了（增删改、选号设置、全局设置）。返回取消函数。 */
export function onRegistryChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

export function listAccounts() { return load().accounts.map((a) => ({ ...a })); }
export function getAccount(id) { const a = load().accounts.find((x) => x.id === id); return a ? { ...a } : null; }
export function activeAccountId() { return load().activeId; }
export function routerSettings() { return { ...load().router }; }
export function poolSettings() { return { ...load().settings }; }

export function newAccountId() {
  let id;
  do { id = 'cx-' + randomBytes(4).toString('hex'); } while (load().accounts.some((a) => a.id === id));
  return id;
}

/** 新增或整条更新（登录成功后补全信息用）。 */
export function upsertAccount(entry) {
  const reg = load();
  const i = reg.accounts.findIndex((a) => a.id === entry.id);
  if (i >= 0) reg.accounts[i] = { ...reg.accounts[i], ...entry };
  else reg.accounts.push({ shared: false, disabled: false, addedAt: Date.now(), ...entry });
  save('upsert');
  return getAccount(entry.id);
}

// 管理员在界面上能改的字段
const EDITABLE = { label: (v) => String(v || '').trim().slice(0, 40), shared: (v) => v === true, disabled: (v) => v === true };
export function updateAccount(id, patch = {}) {
  const reg = load();
  const a = reg.accounts.find((x) => x.id === id);
  if (!a) return null;
  for (const [k, fix] of Object.entries(EDITABLE)) {
    if (!Object.hasOwn(patch, k)) continue;
    const v = fix(patch[k]);
    if (k === 'label' && !v) continue;
    a[k] = v;
  }
  save('update');
  return { ...a };
}

/** 记登录 / 账号信息（来自 account/read）。只收这几个键。 */
export function noteAccountInfo(id, info = {}) {
  const reg = load();
  const a = reg.accounts.find((x) => x.id === id);
  if (!a) return null;
  let changed = false;
  for (const k of ['email', 'plan', 'workspaceName', 'chatgptAccountId', 'authMode', 'lastLoginAt']) {
    if (!Object.hasOwn(info, k)) continue;
    const v = info[k] == null ? null : (typeof info[k] === 'number' ? info[k] : String(info[k]).slice(0, 200));
    if (a[k] !== v) { a[k] = v; changed = true; }
  }
  if (changed) save('info');
  return { ...a };
}

export function removeAccount(id) {
  if (id === LOCAL_ID) return false;
  const reg = load();
  const i = reg.accounts.findIndex((a) => a.id === id);
  if (i < 0) return false;
  reg.accounts.splice(i, 1);
  if (reg.activeId === id) reg.activeId = LOCAL_ID;
  save('remove');
  return true;
}

export function setActive(id) {
  const reg = load();
  if (!reg.accounts.some((a) => a.id === id)) return false;
  if (reg.activeId === id) return true;
  reg.activeId = id;
  save('active');
  return true;
}

/** 调整顺序（primary / fill 策略按这个顺序取号）。 */
export function moveAccount(id, toIndex) {
  const reg = load();
  const i = reg.accounts.findIndex((a) => a.id === id);
  if (i < 0) return false;
  const [a] = reg.accounts.splice(i, 1);
  const j = Math.max(0, Math.min(reg.accounts.length, Math.floor(Number(toIndex) || 0)));
  reg.accounts.splice(j, 0, a);
  save('move');
  return true;
}

export function setRouterSettings(patch = {}) {
  const r = load().router;
  if (Object.hasOwn(patch, 'enabled')) r.enabled = patch.enabled === true;
  if (Object.hasOwn(patch, 'strategy') && STRATEGIES.includes(patch.strategy)) r.strategy = patch.strategy;
  if (Object.hasOwn(patch, 'seamless')) r.seamless = patch.seamless !== false;
  save('router');
  return { ...r };
}

/** 全局设置（第十一节）：只认已知键，类型不对的丢掉。 */
export function setPoolSettings(patch = {}) {
  const s = load().settings;
  const num = (v, lo, hi) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : undefined; };
  if (Object.hasOwn(patch, 'idleStopMinutes')) { const n = num(patch.idleStopMinutes, 0, 24 * 60); if (n !== undefined) s.idleStopMinutes = n; }
  if (Object.hasOwn(patch, 'memberMaxRuns')) { const n = num(patch.memberMaxRuns, 1, 20); if (n !== undefined) s.memberMaxRuns = n; }
  if (Object.hasOwn(patch, 'goalsEnabled')) s.goalsEnabled = patch.goalsEnabled === true;
  for (const k of ['features', 'behavior']) {
    if (Object.hasOwn(patch, k) && patch[k] && typeof patch[k] === 'object') s[k] = { ...(s[k] || {}), ...patch[k] };
  }
  // 审批按身份再合一层：只改管理员的审批策略时，不能把他已存的沙箱档冲掉
  if (Object.hasOwn(patch, 'approval') && patch.approval && typeof patch.approval === 'object') {
    const cur = s.approval && typeof s.approval === 'object' ? s.approval : {};
    const next = { ...cur };
    for (const [who, v] of Object.entries(patch.approval)) {
      if (v && typeof v === 'object') next[who] = { ...(cur[who] || {}), ...v };
    }
    s.approval = next;
  }
  save('settings');
  return { ...s };
}
