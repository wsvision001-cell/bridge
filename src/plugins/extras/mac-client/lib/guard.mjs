// 会话拦截：这一轮的工作目录用不了时，直接拦下消息，不进 agent。
//
// 两种情形（谁受影响见各自的条件）：
//   1. 服务端连不上工作目录所在的 NAS（成员目录在 NAS 上而 NAS 不通；管理员的项目在某条规则的服务端前缀下而那里不通）。
//      所有管理员和成员的会话都受影响——服务端自己都读不到，agent 也干不了活。
//   2. 服务端能访问，但会话连着的那台 Mac 上应挂的盘没挂上。只对会用到 Mac 挂载的人：管理员和完全信任档成员
//      （普通档成员的 Mac 本来就不挂 NAS）。
// 检查本身出错一律不拦（只记日志）：宁可放过，不误伤。
// 不改工作目录、不改对照表：只回一句话，让人去处理。

import { parsePath } from './paths.mjs';
import { isMacDevice, targetsOf } from './devices.mjs';

export const MSG_NAS = '工作空间所在的 NAS 无法访问，请管理员检查';
export const msgMac = (share) => `这台 Mac 上 ${String(share || '共享').slice(0, 60)} 未挂载，请检查 NAS 或联系管理员`;

const PASS = Object.freeze({ block: false });
const WARN_EVERY_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 6000;

/**
 * deps：
 *   health.downFor(路径, { timeoutMs }) → 管着这条路径、而且现在不通的范围（nas-health，带缓存）
 *   health.cachedDownFor?(路径) → 仅看缓存里已确认不通的范围（超时兜底）
 *   planner.mountIssue({ device, accountId, cwd }) → { missing, share, … } | null
 *   ownDevices(身份) → 设备列表；linkOf(身份, 会话 id) → 设备 id / 'none' / undefined
 *   warn(文字)、now()、timeoutMs（总耗时硬上限，默认 6 秒，留足余量低于钩子超时）
 */
export function createGuard(deps) {
  const now = deps.now || Date.now;
  const warn = deps.warn || (() => {});
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let lastWarn = -Infinity;
  const complain = (e) => {
    if (now() - lastWarn < WARN_EVERY_MS) return;
    lastWarn = now();
    warn('拦截检查出错（不拦）：' + String(e?.message || e).slice(0, 120));
  };

  // 完全信任档 / 管理员才会用到 Mac 挂载
  const usesMacMounts = (id) => id.kind === 'admin' || id.shell === true || (id.shell === undefined && id.tier !== 'user');

  async function check(identity, cwd, sessionId) {
    if (!identity || (identity.kind !== 'admin' && identity.kind !== 'user')) return PASS;
    const text = String(cwd || identity.cwd || '');
    const p = parsePath(text);
    if (!p || p.kind === 'posix') return PASS;

    const downOpts = timeoutMs > 0 ? { timeoutMs: Math.min(5500, timeoutMs) } : undefined;
    if ((await deps.health.downFor(text, downOpts)).length) return { block: true, kind: 'nas', reason: MSG_NAS };

    if (!usesMacMounts(identity)) return PASS;
    const devices = await deps.ownDevices(identity);
    if (!devices.some(isMacDevice)) return PASS;
    const link = await deps.linkOf(identity, sessionId);
    const targets = targetsOf(devices, link).filter((d) => d.online);
    if (!targets.length) return PASS;
    const accountId = identity.kind === 'user' ? String(identity.user || '') : null;
    const verdicts = await Promise.all(targets.map((d) => deps.planner.mountIssue({ device: { id: d.id, name: d.name }, accountId, cwd: p })));
    // 好几台在线的 Mac、会话没指名时，要每一台都有证据说没挂上才拦
    if (verdicts.every((v) => v && v.missing === true)) return { block: true, kind: 'mac', reason: msgMac(verdicts[0].share) };
    return PASS;
  }

  /** → { block: false } | { block: true, kind: 'nas' | 'mac', reason } */
  async function decide({ identity, cwd, sessionId }) {
    if (!(timeoutMs > 0)) {
      try { return await check(identity, cwd, sessionId); }
      catch (e) { complain(e); return PASS; }
    }
    const TIMED_OUT = Symbol('timeout');
    const text = String(cwd || identity?.cwd || '');
    const live = Promise.resolve().then(() => check(identity, cwd, sessionId));
    live.catch(() => {});
    let handle;
    const timeout = new Promise((resolve) => { handle = setTimeout(() => resolve(TIMED_OUT), timeoutMs); handle.unref?.(); });
    try {
      const res = await Promise.race([live, timeout]);
      if (res !== TIMED_OUT) return res;
      // 超过总耗时上限：按已有缓存状态兜底，确认不通才拦，没有证据就放行
      const p = parsePath(text);
      if (identity && (identity.kind === 'admin' || identity.kind === 'user') && p && p.kind !== 'posix') {
        try {
          if ((deps.health.cachedDownFor?.(text) || []).length) return { block: true, kind: 'nas', reason: MSG_NAS };
        } catch {}
      }
      complain(new Error('拦截检查超时'));
      return PASS;
    } catch (e) { complain(e); return PASS; }
    finally { clearTimeout(handle); }
  }

  return { decide };
}
