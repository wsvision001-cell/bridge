// 会话连了哪台设备（输入框下方的设备芯片 / agent 的 devices(use=…) 写的那个）。
//
// 插件的公共接口（ctx、turn、ctx.ops.call 的只读操作）里没有这一项，只能借核心的内部函数——这是本插件唯一碰 @bridge/core 的地方。
// 用动态 import 并整个包在 try 里：bridge 升级改了名字、或者以后插件挪进独立进程拿不到它，都只回 undefined，
// 调用方按「自动」处理（见 devices.targetsOf），提示可能多点出一台在线的 Mac，但绝不会让这一轮出错。
// 上游在 turn 上带出会话连接的设备（或给一个只读操作）之后，这个文件可以整个删掉。

let linkFn;   // undefined = 还没试过；null = 拿不到

async function load() {
  if (linkFn !== undefined) return linkFn;
  try {
    const m = await import('@bridge/core/runtime/chat-prefs.mjs');
    linkFn = typeof m.deviceLinkFor === 'function' ? m.deviceLinkFor : null;
  } catch { linkFn = null; }
  return linkFn;
}

/** → 设备 id / 'none' / undefined（自动或拿不到）。identity 是这一轮的身份上下文（turn.ctx）。 */
export async function sessionDeviceLink(identity, sessionId) {
  if (!identity || !sessionId) return undefined;
  const fn = await load();
  if (!fn) return undefined;
  try { return fn(identity, sessionId) || undefined; } catch { return undefined; }
}
