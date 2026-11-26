// 成员工作空间总规则：Mac 上的路径模板（含 {账号}）、代入某个账号后的规则，以及「成员围栏」。
//
// 围栏的用意：成员会话本来就能看到「所有 Mac」的规则和按设备 id 写给他自己 Mac 的规则。管理员若写过
// \\nas\share ↔ /Volumes/share，而 usersRoot 恰好在这个共享下面，成员就能把 _system 或别人的目录换算出来。
// 所以成员会话里的每次换算，都按「服务端那一侧」的路径再查一遍：落在用户区（usersRoot、_system、任何成员目录）里、
// 却不在他自己的目录里，或者落在他自己的 .bridge 里，一律不换。
// 全是纯函数，不碰文件系统和网络；位置（原写法、UNC 写法）由调用方（planner.mjs）解析好了传进来。

import { parsePath, formatPath, posixSegOk, isWithinParsed } from './paths.mjs';

export const PLACEHOLDERS = Object.freeze(['{账号}', '{account}']);
// 不以 _ 开头：碰不到 _system、_groups 这类系统目录；账号 id 的形状见 users.mjs
export const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
export const MEMBER_NOTE = '成员工作空间';

/**
 * 解析模板。占位符必须单独占一整段、只出现一次；其余各段要能原样放进 POSIX 路径；不收相对路径、根、含 .. 的写法。
 * → { ok:true, segs, at（占位段的下标）, endsWithId } | { ok:false, problem }
 */
export function parseTemplate(str) {
  if (typeof str !== 'string' || !str.trim()) return { ok: false, problem: '还没写 Mac 上的路径模板' };
  const raw = str.trim().normalize('NFC');
  if (/[\0\r\n]/.test(raw)) return { ok: false, problem: '模板里有换行或不可见字符' };
  if (!raw.startsWith('/') || raw.startsWith('//')) return { ok: false, problem: '模板要写成 / 开头的 Mac 路径，如 /Volumes/{账号}' };
  if (raw.split('/').some((s) => s === '..' || s === '.')) return { ok: false, problem: '模板里不能有 . 或 ..' };
  const p = parsePath(raw, { slashes: 'posix' });
  if (!p || p.kind !== 'posix' || !p.segs.length) return { ok: false, problem: '模板不是合法的 Mac 路径' };
  let count = 0;
  let at = -1;
  p.segs.forEach((s, i) => {
    const hits = PLACEHOLDERS.reduce((n, ph) => n + s.split(ph).length - 1, 0);
    count += hits;
    if (hits && PLACEHOLDERS.includes(s)) at = i;
  });
  if (count === 0) return { ok: false, problem: '模板里必须有 {账号} 占位符' };
  if (count > 1) return { ok: false, problem: '{账号} 只能出现一次' };
  if (at < 0) return { ok: false, problem: '{账号} 要单独占一段，如 /Volumes/{账号}，不能写成 x-{账号}' };
  for (let i = 0; i < p.segs.length; i++) {
    if (i === at) continue;
    if (/[{}]/.test(p.segs[i])) return { ok: false, problem: '模板里除了 {账号} 不认别的花括号写法' };
    if (!posixSegOk(p.segs[i])) return { ok: false, problem: '模板里有不能用的路径段' };
  }
  return { ok: true, segs: p.segs, at, endsWithId: at === p.segs.length - 1 };
}

/** 模板 + 账号 id → POSIX 路径对象；id 不合格（_system、大写、空串……）或模板无效回 null。 */
export function instantiate(tpl, id) {
  if (!tpl || tpl.ok !== true || typeof id !== 'string' || !ACCOUNT_ID_RE.test(id)) return null;
  const segs = tpl.segs.map((s, i) => (i === tpl.at ? id : s));
  return { kind: 'posix', segs };
}

/**
 * 某个成员的规则。spellings：这个成员目录在服务端的几种写法（字符串或 parsePath 的结果），原写法排第一，UNC 写法在后。
 * 每条：{ n:0, server, mac, device:'', note, member:true }（和 normalizeRules 的规则同形，translatePath 直接能用）。
 */
export function memberRules({ tpl, id, spellings }) {
  const mac = instantiate(tpl, id);
  if (!mac) return [];
  const out = [];
  const seen = new Set();
  for (const sp of Array.isArray(spellings) ? spellings : []) {
    const server = typeof sp === 'string' ? parsePath(sp) : sp;
    if (!server || server.kind === 'posix' && !server.segs.length) continue;
    const key = formatPath(server).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ n: 0, server, mac, device: '', note: MEMBER_NOTE, mount: true, member: true });
  }
  return out;
}

const parsed = (v) => (typeof v === 'string' ? parsePath(v) : v || null);
const child = (p, name) => (p ? { ...p, segs: [...p.segs, name] } : null);

/**
 * 用户区：usersRoot、_system 的原写法与 UNC 写法，以及个别「成员目录被做成链接、指向 usersRoot 的 UNC 之外」的成员目录。
 * root / system / rootUnc / memberUnc 是字符串（或已解析的路径）；memberUnc = { 账号 id: UNC 字符串 }。
 * → { list: [路径对象…], roots: [usersRoot 的各种写法], memberUnc }
 */
export function buildUserAreas({ root, system, rootUnc, systemUnc, memberUnc = {} }) {
  const r = parsed(root);
  const ru = parsed(rootUnc);
  const list = [];
  const add = (p) => { if (p && !list.some((x) => formatPath(x).toLowerCase() === formatPath(p).toLowerCase())) list.push(p); };
  add(r);
  add(ru);
  add(parsed(system) || child(r, '_system'));
  add(parsed(systemUnc) || child(ru, '_system'));
  const mu = {};
  for (const [id, u] of Object.entries(memberUnc || {})) {
    const p = parsed(u);
    if (p) { mu[id] = p; add(p); }
  }
  return { list, roots: [r, ru].filter(Boolean), memberUnc: mu };
}

/**
 * 某个成员的围栏。areas 来自 buildUserAreas；'*' = 读不到 usersRoot，全部拒绝。
 * self = 他自己目录的各种写法：usersRoot\<id>、UNC 写法（按根推出的、以及单独定位到的）。
 * → { areas, self, denies(服务端路径对象) → boolean }
 */
export function fenceFor({ areas, id }) {
  if (areas === '*') {
    const f = { areas: '*', self: [], denies: () => true };
    return f;
  }
  const self = [];
  if (typeof id === 'string' && ACCOUNT_ID_RE.test(id)) {
    const add = (p) => { if (p && !self.some((x) => formatPath(x).toLowerCase() === formatPath(p).toLowerCase())) self.push(p); };
    for (const r of areas?.roots || []) add(child(r, id));
    add(areas?.memberUnc?.[id]);
  }
  const fence = { areas, self, denies: (p) => deniedServer(p, fence) };
  return fence;
}

/**
 * 这个服务端路径（parsePath 的结果）该不该拒绝：
 *   在自己目录里 → 放行，但自己的 .bridge 里（系统数据，成员不该碰）拒绝；
 *   在用户区里却不在自己目录里（_system、别人的目录、usersRoot 本身）→ 拒绝；
 *   和用户区无关（项目盘之类）→ 放行。
 */
export function deniedServer(p, fence) {
  if (!fence || fence.areas === '*') return true;
  if (!p) return true;
  for (const s of fence.self) {
    if (isWithinParsed(s, p)) return isWithinParsed(child(s, '.bridge'), p);
  }
  return (fence.areas?.list || []).some((a) => isWithinParsed(a, p));
}
