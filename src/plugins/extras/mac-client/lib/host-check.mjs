// 这一轮的身份是不是服务器主机本人：决定规则里写的设备名算不算数（见 paths.ruleFitsDevice）。
//
// 插件公共接口里没有现成的判断，按核心的口径用 can(身份, 'server.manage')（与 ctx.http.host 同一个判断），
// 同 session-link.mjs 一样动态 import、整个包在 try 里：拿不到就一律当成员（只按设备 id 认），宁可主机少看到一条按名字写的规则，
// 也不让成员借同名设备看到主机的规则。

let canFn;   // undefined = 还没试过；null = 拿不到

async function load() {
  if (canFn !== undefined) return canFn;
  try {
    const m = await import('@bridge/core/runtime/principal.mjs');
    canFn = typeof m.can === 'function' ? m.can : null;
  } catch { canFn = null; }
  return canFn;
}

/** identity 是 turn.ctx / ctx.http.user 回的身份上下文。 */
export async function isServerHost(identity) {
  if (!identity) return false;
  const can = await load();
  if (!can) return false;
  try { return !!can(identity, 'server.manage'); } catch { return false; }
}
