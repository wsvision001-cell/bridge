// 从核心读成员目录的位置和账号列表。
//
// 插件的 ctx.runtime 里没有 usersRoot（只有 production / port / dataRoot 等），插件也不能改核心，
// 所以和 host-check.mjs、session-link.mjs 一样动态 import 核心模块、整个包在 try 里：拿不到就回 null，
// 调用方（成员围栏）按「读不到 = 一律拒绝」处理，宁可少给，不放过 _system。
// 上游以后在 ctx.runtime 里带出 usersRoot，这个文件改一行就行。

import path from 'node:path';

const DEFAULT_IMPORT = (spec) => import(spec);

/**
 * deps.importer：(模块说明符) => Promise<module>，单测注入假的（真的 config 模块会在数据根里建目录）。
 * 结果缓存在这个闭包里：进程内 usersRoot 不会变；账号列表每次现读（便宜，核心里是热读的 JSON）。
 */
export function makeCoreInfo(deps = {}) {
  const importer = deps.importer || DEFAULT_IMPORT;
  let rootInfo;   // undefined = 还没试过；null = 拿不到

  async function usersRootInfo() {
    if (rootInfo !== undefined) return rootInfo;
    try {
      const m = await importer('@bridge/core/config/index.mjs');
      const root = typeof m.NATIVE_ROOT === 'string' ? m.NATIVE_ROOT.trim() : '';
      if (!root || (!path.isAbsolute(root) && !/^[\\/]{2}/.test(root))) { rootInfo = null; return rootInfo; }
      const system = typeof m.SYSTEM_DIR === 'string' && m.SYSTEM_DIR.trim() ? m.SYSTEM_DIR.trim() : path.join(root, '_system');
      rootInfo = { root, system };
    } catch { rootInfo = null; }
    return rootInfo;
  }

  /**
   * 服务端实际监听的地址（核心 config 的 LISTEN_HOST；桌面本机实例已在里面折成回环）。ctx.runtime 里只有端口没有它，
   * 自己连自己要靠它判断该连回环还是某块网卡的地址（见 device-auth.mjs loopbackOrigin）。拿不到回 null。
   */
  let listen;   // undefined = 还没试过
  async function listenHost() {
    if (listen !== undefined) return listen;
    try {
      const m = await importer('@bridge/core/config/index.mjs');
      const h = typeof m.LISTEN_HOST === 'string' ? m.LISTEN_HOST.trim() : '';
      listen = h || null;
    } catch { listen = null; }
    return listen;
  }

  /**
   * → [{ id, name, disabled, tier, service, trustPending }] | null（拿不到）。只取需要的字段，不带密码哈希、额度这类东西。
   * trustPending：分档之前建的完全信任账号，管理员还没「确认保留」（核心 users.mjs）；只有 pro 档才算。
   */
  async function listAccounts() {
    try {
      const m = await importer('@bridge/core/users.mjs');
      if (typeof m.listUsers !== 'function') return null;
      const list = await m.listUsers();
      if (!Array.isArray(list)) return null;
      return list.filter((u) => u && typeof u.id === 'string' && u.id).map((u) => ({
        id: u.id, name: String(u.name || u.id), disabled: !!u.disabled, tier: u.tier === 'user' ? 'user' : 'pro', service: !!u.service,
        trustPending: u.tier !== 'user' && u.trustPending === true,
      }));
    } catch { return null; }
  }

  return { usersRootInfo, listAccounts, listenHost };
}

const shared = makeCoreInfo();
export const usersRootInfo = shared.usersRootInfo;
export const listAccounts = shared.listAccounts;
export const listenHost = shared.listenHost;
