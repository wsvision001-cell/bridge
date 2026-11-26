'use strict';

// 设备「命令执行」与「终端」在各平台上的差异：用哪个 shell、子进程拿到什么环境、超时怎么收整棵进程、
// 报错里该怎么称呼这个平台的东西。纯逻辑，不 require electron，平台一律当参数传（单测在 Windows 上验 macOS 的语义）。
//
// 只有 macOS / Linux 走这里的新逻辑；Windows 的 PowerShell 路径仍在 device-agent.cjs 里原样不动，
// 这里对 win32 一律回「不介入」（env 返回 undefined、kill 返回 false）。

const os = require('node:os');
const fs = require('node:fs');

// 从访达 / 登录项 / Dock 启动的 GUI 应用，PATH 只有 launchd 给的 /usr/bin:/bin:/usr/sbin:/sbin。
// 登录 shell（-l）会读 ~/.zprofile，但很多人把 Homebrew 的 PATH 写在 ~/.zshrc 里，非交互的 -c 读不到。
// 兜底只【追加到末尾】：用户自己（/etc/paths、~/.zprofile）排好的顺序不动，我们只是让「完全没配到」的常见目录不至于找不到命令。
// 代价：这些目录排在系统目录之后，所以 /usr/bin 里同名的系统自带版本（例如 git、python3 的 Xcode 垫片）会先于 Homebrew 的；
// 想要 Homebrew 版优先的用户本来就该在 ~/.zprofile 里写 brew shellenv，那样会排在最前、不受这里影响。
// 不用 -i：交互模式会读 ~/.zshrc，但会带出提示符 / 插件框架的输出、'no job control' 警告，装了 oh-my-zsh 的机器上还慢得明显。
const MAC_EXTRA_PATH_DIRS = ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', '/usr/local/sbin'];
const MAC_EXTRA_HOME_DIRS = ['.local/bin'];
const MAC_DEFAULT_SHELL = '/bin/zsh';
// 跑命令只认 zsh / bash：命令是 POSIX 写法，$SHELL 是 fish、nu 这类时 `-lc` 的语法不通，宁可回退
const MAC_COMMAND_SHELLS = new Set(['zsh', 'bash']);
const UTF8_LOCALE = 'en_US.UTF-8';

const isWin = (platform) => platform === 'win32';

/** 往 PATH 末尾补上缺的、且真存在的目录；已有的不动、不重排。 */
function supplementPath(current, extraDirs, exists) {
  const parts = String(current || '').split(':').filter(Boolean);
  const have = new Set(parts);
  for (const dir of extraDirs) {
    if (have.has(dir)) continue;
    let ok = false;
    try { ok = exists(dir); } catch {}
    if (ok) { parts.push(dir); have.add(dir); }
  }
  return parts.join(':');
}

/**
 * 没有任何 locale 变量时补 LANG：访达启动的应用没有 LANG，命令按 C locale 吐字节，
 * 终端里的中文会变成问号 / 方块。已经有的（用户自己的选择）不碰。
 */
function withUtf8Locale(env) {
  const set = (k) => typeof env[k] === 'string' && env[k] !== '';
  if (set('LC_ALL') || set('LC_CTYPE') || set('LANG')) return env;
  return { ...env, LANG: UTF8_LOCALE };
}

/** 登录 shell 的可执行文件：SHELL 有值且（给了 exists 时）真存在就用它；macOS 回退 /bin/zsh（自带的 bash 是 3.2），其它回退 bash。 */
function loginShell({ platform = process.platform, env = process.env, exists = fs.existsSync } = {}) {
  const fallback = platform === 'darwin' ? MAC_DEFAULT_SHELL : 'bash';
  const sh = String(env.SHELL || '').trim();
  if (!sh) return fallback;
  if (platform === 'darwin' && sh.startsWith('/')) {
    let ok = false;
    try { ok = exists(sh); } catch {}
    if (!ok) return fallback;
  }
  return sh;
}

/** 子进程环境。Windows 与 Linux 返回 undefined（沿用 process.env，行为不变）；macOS 补 PATH 兜底与 UTF-8 locale。 */
function childEnv({ platform = process.platform, env = process.env, exists = fs.existsSync, homedir = os.homedir() } = {}) {
  if (platform !== 'darwin') return undefined;
  const extra = [...MAC_EXTRA_PATH_DIRS, ...MAC_EXTRA_HOME_DIRS.map((d) => `${homedir}/${d}`)];
  const out = { ...withUtf8Locale(env), PATH: supplementPath(env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin', extra, exists) };
  return out;
}

/**
 * 跑一条命令的 shell 与子进程选项（仅非 Windows）。
 * detached：子进程自己 setsid 成进程组长，超时 / 急停时才能整组收掉，而不是只杀 shell、把 npm run 起的 node 留成孤儿。
 */
function commandShell(opts = {}) {
  const platform = opts.platform || process.platform;
  let file = loginShell(opts);
  if (platform === 'darwin' && !MAC_COMMAND_SHELLS.has(file.split('/').pop())) file = MAC_DEFAULT_SHELL;
  const env = childEnv(opts);
  return { file, argsFor: (command) => ['-lc', command], spawnOptions: { detached: true, ...(env ? { env } : {}) } };
}

/** 开终端的 shell、参数与环境。Windows 保持 PowerShell；env 为 undefined 表示用 process.env。 */
function terminalShell(opts = {}) {
  const platform = opts.platform || process.platform;
  if (isWin(platform)) return { file: 'powershell.exe', args: ['-NoLogo'], env: undefined };
  const env = childEnv(opts);
  // 终端是 xterm.js：TERM 不管从哪继承来（访达启动时可能是空或 dumb）都按它的能力给
  const termEnv = env ? { ...env, TERM: 'xterm-256color', COLORTERM: env.COLORTERM || 'truecolor' } : undefined;
  return { file: loginShell(opts), args: ['-l'], env: termEnv };
}

/**
 * 收掉一个以 detached 起的子进程【整组】。pid 取负 = 进程组号，组号就是它自己的 pid（setsid 保证）。
 * 守卫：pid 必须是大于 1 的整数、不是客户端自己——kill(-1) 会杀掉当前用户的所有进程，kill(-自己的组) 会杀掉客户端。
 * 组杀不成（组已经没了 / 没权限）退回只杀子进程本身。返回是否发出了组信号。
 */
function killProcessGroup(child, { platform = process.platform, kill = process.kill.bind(process), signal = 'SIGKILL', selfPid = process.pid } = {}) {
  if (isWin(platform) || !child) return false;
  const pid = child.pid;
  if (Number.isInteger(pid) && pid > 1 && pid !== selfPid) {
    try { kill(-pid, signal); return true; } catch {}
  }
  try { child.kill(signal); } catch {}
  return false;
}

/**
 * 超时后收整组，并盯一眼收没收干净：孙进程自己 setsid 逃出了进程组、还攥着 stdout / stderr 管道时，shell 死了 close 也不来，
 * 这条命令就永远不返回。过了 graceMs 调用方还没把返回的计时器清掉，就把管道销毁、交给 onStuck 去收尾。仅非 Windows。
 */
function killAndReap(child, onStuck, { graceMs = 1500, ...opts } = {}) {
  killProcessGroup(child, opts);
  const timer = setTimeout(() => {
    for (const stream of [child && child.stdout, child && child.stderr, child && child.stdin]) { try { if (stream) stream.destroy(); } catch {} }
    onStuck();
  }, graceMs);
  if (timer.unref) timer.unref();
  return timer;
}

/**
 * 终端的 shell 由 forkpty 起、是自己会话的组长（组号 = pid）：整组同步发信号，shell 里跑着的后台任务（dev server 之类）一起收到，
 * node-pty 自己的 kill 只发给 shell 一个进程。同步发出，客户端马上退出也来得及。Windows 不介入（回 false）。
 */
function signalPtyGroup(pty, signal, opts = {}) {
  if (!pty) return false;
  return killProcessGroup({ pid: pty.pid, kill: (sig) => pty.kill(sig) }, { ...opts, signal });
}

// 报错里的平台说法
const absPathExample = (platform) => (isWin(platform) ? 'C:\\Users\\...' : platform === 'darwin' ? '/Users/<用户名>/...' : '/home/<用户名>/...');
const globFallbackHint = (platform) => (isWin(platform) ? 'Get-ChildItem -Recurse' : 'find . -name ...');
const trashName = (platform) => (platform === 'darwin' ? '废纸篓' : '回收站');

/**
 * macOS 的隐私保护（TCC）拦下桌面 / 文档 / 下载 / 外接盘等目录时报 EPERM，裸的 "operation not permitted" 没人看得懂。
 * 只给 darwin 加一句去哪里放行；其它平台与其它错误原样返回。
 */
function explainFsError(error, platform = process.platform) {
  if (platform !== 'darwin' || !error || error.code !== 'EPERM') return error;
  const hint = '（macOS 的隐私保护拦下了这次访问：请用户在「系统设置 → 隐私与安全性 → 文件与文件夹」里允许 bridge 访问这个位置，或授予「完全磁盘访问权限」）';
  if (String(error.message || '').includes(hint)) return error;
  error.message = `${error.message || 'EPERM'}${hint}`;
  return error;
}

module.exports = {
  MAC_EXTRA_PATH_DIRS, supplementPath, withUtf8Locale, loginShell, childEnv, commandShell, terminalShell,
  killProcessGroup, killAndReap, signalPtyGroup, absPathExample, globFallbackHint, trashName, explainFsError,
};
