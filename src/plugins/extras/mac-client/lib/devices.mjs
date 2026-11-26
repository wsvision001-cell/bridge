// 设备：只经插件公共接口 ctx.ops.call('devices.list') 拿（只读、按调用者身份只列他自己的设备），
// 所以成员的会话只会看到他自己的电脑、只用得上写给他自己电脑（或写给所有 Mac）的对照规则。
// 「写给他自己电脑」在成员的会话里只按设备 id 认：设备名谁都能改成别人的名字（见 paths.ruleFitsDevice）。

import { ruleFitsDevice } from './paths.mjs';

/** 设备是不是 Mac：桌面客户端上报的 os 是 `${os.type()} ${os.release()}`，Mac 上是 Darwin …。 */
export const isMacDevice = (d) => !!d && /^darwin\b|mac\s?os/i.test(String(d.os || ''));

/** 这个身份自己的设备；设备功能关着、身份不能用 bridge 操作等一律当没有设备。 */
export async function ownDevices(ops, who) {
  try {
    const r = await ops.call('devices.list', {}, who ? { who } : {});
    return Array.isArray(r?.devices) ? r.devices : [];
  } catch { return []; }
}

/** 按 id 或名字（不分大小写）找设备。只在调用者自己的设备里找，名字重了也只会找到自己的。 */
export function findDevice(devices, ref) {
  const k = String(ref || '').trim();
  if (!k) return null;
  return devices.find((d) => d.id === k) || devices.find((d) => String(d.name || '').toLowerCase() === k.toLowerCase()) || null;
}

/**
 * 对照表里能用在这些设备上的规则：没写设备的都算；写了的要是这些设备之一（别人的设备永远对不上）。
 * opts.byName：也按设备名认，只给服务器主机本人的会话开（见 paths.ruleFitsDevice）。
 */
export function rulesFor(rules, devices, opts = {}) {
  return rules.filter((r) => !r.device || devices.some((d) => ruleFitsDevice(r, d, opts)));
}

/**
 * 这一轮该提醒哪几台 Mac。link 是会话连接的设备（核心的口径：设备 id / 'none' = 不连 / 空 = 自动）：
 *   · 'none'：一台也不提；
 *   · 设备 id：它是 Mac 就提它，不是就一字不提；
 *   · 自动（或拿不到会话连接，见 session-link.mjs）：恰好一台在线 = 核心也会用它，它是 Mac 才提；
 *     好几台在线时核心要 agent 指名，只把其中的 Mac 点出来。
 */
export function targetsOf(devices, link) {
  if (link === 'none') return [];
  if (link) {
    const d = devices.find((x) => x.id === link);
    return d && isMacDevice(d) ? [d] : [];
  }
  const online = devices.filter((d) => d.online);
  if (online.length === 1) return isMacDevice(online[0]) ? online : [];
  return online.filter(isMacDevice);
}
