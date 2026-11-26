import test from 'node:test';
import assert from 'node:assert/strict';
import { macHint } from './hint.mjs';
import { normalizeRules } from './paths.mjs';
import { fenceFor, buildUserAreas } from './member-rule.mjs';

const MAC = { id: 'd-aaaaaa', name: 'MacBook', online: true, os: 'Darwin 24.1.0', caps: ['shell'] };
const { rules } = normalizeRules([
  { server: 'D:\\work', mac: '/Volumes/work' },
  { server: 'D:\\bridge\\users\\bob', mac: '/Volumes/bob' },
  { server: 'D:\\bridge\\users\\alice-7k3m\\shared', mac: '/Volumes/shared' },
  { server: 'D:\\bridge\\users\\_system', mac: '/Volumes/sys' },
  { server: 'D:\\bridge', mac: '/Volumes/bridge' },
]);
const fence = fenceFor({ areas: buildUserAreas({ root: 'D:\\bridge\\users' }), id: 'alice-7k3m' });

test('主机的提示：不带 member / fence 时和以前一致，只在末尾多一句「没挂上不要改用别的目录」', () => {
  const text = macHint([MAC], rules.slice(0, 1), { tool: 'mcp__mac-client__translate_path', byName: true });
  assert.equal(text, [
    '[macOS 设备] 设备「MacBook」是 macOS，不是 Windows：',
    '- 命令在 zsh 里跑，用 POSIX 写法（ls、cp、$HOME），没有 PowerShell / cmd；路径用 /，如 /Users/<用户名>/…，SMB 共享挂在 /Volumes/<共享名>/…。',
    '- 它不能桌面操控（看屏幕、点击、键入都用不了），只用命令、文件、终端和浏览器。',
    '- 服务端路径在 Mac 上不能直接用，按对照表换前缀（表里没有的就是没共享给 Mac，别猜）：',
    '  D:\\work ↔ /Volumes/work',
    '  换算可调 mcp__mac-client__translate_path。',
    '- 共享没挂上时（换算工具回「NAS 未挂载」，或 /Volumes 下没有那个卷）不要改用别的目录，也不要在 /Volumes 下自己建目录或往本机盘写；如实告诉用户请检查 NAS 或联系管理员。',
  ].join('\n'));
  assert.equal(macHint([], rules), '');
  // 没有对照表也没有成员目录时没什么可换算的，不加这句
  assert.doesNotMatch(macHint([MAC], [], { tool: 'T' }), /NAS 未挂载/);
});

test('成员的提示：多一段固定文字的工作目录行；规则先过围栏', () => {
  const member = { server: 'D:\\bridge\\users\\alice-7k3m', mac: '/Volumes/alice-7k3m' };
  const text = macHint([MAC], rules, { tool: 'T', member, fence });
  const lines = text.split('\n');
  assert.equal(lines[2], '- 你的工作目录 D:\\bridge\\users\\alice-7k3m 在你的 Mac 上是 /Volumes/alice-7k3m（.bridge 不在 Mac 上用）。');
  assert.equal(lines[3], '  别的位置要是下面有对照表就按表换；表里没有、或换算回「不换算」的，就是没共享给你的 Mac，别自己拼路径。');
  assert.match(text, /D:\\work ↔ \/Volumes\/work/);
  assert.match(text, /alice-7k3m\\shared ↔ \/Volumes\/shared/, '自己目录下的规则照列');
  assert.doesNotMatch(text, /bob/, '别人的目录不列');
  assert.doesNotMatch(text, /_system/, '_system 不列');
  assert.match(text, /D:\\bridge ↔ \/Volumes\/bridge/, 'usersRoot 上级的规则照列，具体路径换算时由围栏拦下');
  // 文字稳定：不含在线状态、时间
  assert.equal(macHint([MAC], rules, { tool: 'T', member, fence }), text);
});

test('成员的提示：没有管理员规则时不写「还没配对照表」，只有自己的那一行', () => {
  const member = { server: 'D:\\bridge\\users\\alice-7k3m', mac: '/Volumes/alice-7k3m' };
  const text = macHint([MAC], [], { tool: 'T', member, fence });
  assert.doesNotMatch(text, /还没配路径对照表/);
  assert.match(text, /你的工作目录/);
  assert.match(text, /换算可调 T/);
});

test('成员的提示：member 缺一边（模板无效）就不写那一行', () => {
  assert.doesNotMatch(macHint([MAC], rules, { member: { server: 'x', mac: '' }, fence }), /你的工作目录/);
});
