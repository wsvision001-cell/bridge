// 给 agent 的 macOS 提示：只在这一轮要用到 Mac 设备时出现，几行说清要点。
// 不是 Mac 就回空串（一个字都不加）——提示进系统提示、也进常驻 CLI 的签名，内容变了下一条消息会冷起，所以别放会频繁变的东西（在线状态、时间）。

import { describeRule } from './paths.mjs';
import { rulesFor } from './devices.mjs';

const MAX_RULES = 12;
const quote = (d) => `「${String(d.name || d.id || '').slice(0, 40)}」`;

/**
 * targets：这一轮要提醒的 Mac 设备（devices.targetsOf 的结果）；rules：整张对照表（normalizeRules 的 rules）；
 * tool：换算工具在这个 agent 眼里的名字；byName：规则里的设备名也认（只给服务器主机本人的会话，见 paths.ruleFitsDevice）。
 */
export function macHint(targets, rules, { tool = '', byName = false } = {}) {
  if (!Array.isArray(targets) || !targets.length) return '';
  const names = targets.map(quote).join('');
  const lines = [`[macOS 设备] 设备${names}是 macOS，不是 Windows：`];
  lines.push('- 命令在 zsh 里跑，用 POSIX 写法（ls、cp、$HOME），没有 PowerShell / cmd；路径用 /，如 /Users/<用户名>/…，SMB 共享挂在 /Volumes/<共享名>/…。');
  const noDesktop = targets.filter((d) => !(Array.isArray(d.caps) && d.caps.includes('desktop')));
  if (noDesktop.length) lines.push(`- ${noDesktop.length === targets.length ? '它' : '设备' + noDesktop.map(quote).join('')}不能桌面操控（看屏幕、点击、键入都用不了），只用命令、文件、终端和浏览器。`);
  const usable = rulesFor(rules || [], targets, { byName });
  if (usable.length) {
    lines.push('- 服务端路径在 Mac 上不能直接用，按对照表换前缀（表里没有的就是没共享给 Mac，别猜）：');
    for (const r of usable.slice(0, MAX_RULES)) lines.push(`  ${describeRule(r)}${r.device ? `（只限设备「${r.device}」）` : ''}`);
    if (usable.length > MAX_RULES) lines.push(`  …另有 ${usable.length - MAX_RULES} 条`);
    if (tool) lines.push(`  换算可调 ${tool}。`);
  } else {
    lines.push('- 服务端路径在 Mac 上不能直接用；还没配路径对照表，要在 Mac 上操作服务端的文件时先问用户共享挂在哪。');
  }
  return lines.join('\n');
}
