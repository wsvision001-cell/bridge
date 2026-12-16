'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { t } = require('./i18n.cjs');

const fold = (value) => process.platform === 'win32' ? value.toLowerCase() : value;

function isInside(root, target) {
  const base = path.resolve(root);
  const hit = path.resolve(target);
  // 盘符根是 Windows 唯一 resolve 后带尾分隔符的形态（'C:\'），直接拼 path.sep 会得到
  // 'C:\\' 双反斜杠前缀——任何子路径都匹配不上，整个盘位置「根能列、进子目录必越界」。
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  return fold(hit) === fold(base) || fold(hit).startsWith(fold(prefix));
}

function resolveUnderRoot(root, rel = '', { writable = false, allowRoot = true } = {}) {
  const base = path.resolve(String(root || ''));
  const raw = String(rel || '').replace(/\0/g, '');
  if (path.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw) || /^\\\\/.test(raw)) throw new Error(t('仅允许工作空间内的相对路径'));
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  if (parts.some((part) => part === '.' || part === '..')) throw new Error(t('路径包含无效的「.」或「..」片段'));
  // 点开头的目录/文件是普通内容（Windows 的「隐藏」是文件属性、不是名字里的点），
  // 从前这里连写都不给，于是 .gam 这类目录在工作空间里能看不能动。授权边界是 isInside
  // 与上面那两条（禁绝对路径 / 禁 . 与 ..），跟名字开不开头带点无关。
  const target = path.resolve(base, ...parts);
  if (!isInside(base, target)) throw new Error(t('路径超出允许范围'));
  if (!allowRoot && fold(target) === fold(base)) throw new Error(t('无法操作工作空间根目录'));
  return {
    root: base,
    target,
    rel: path.relative(base, target).split(path.sep).join('/'),
  };
}

function safeName(value) {
  const name = String(value || '').trim();
  if (!name || name === '.' || name === '..') throw new Error(t('名称不能为空'));
  if (/[<>:"/\\|?*\0-\x1f]/.test(name) || /[. ]$/.test(name)) throw new Error(t('名称包含 Windows 不允许的字符'));
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) throw new Error(t('该名称为 Windows 保留名称'));
  return name;
}

function uniqueDestination(target) {
  if (!fs.existsSync(target)) return target;
  const dir = path.dirname(target);
  const ext = path.extname(target);
  const stem = path.basename(target, ext);
  for (let index = 2; index < 10_000; index += 1) {
    const candidate = path.join(dir, `${stem} (${index})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error(t('未找到可用的目标名称'));
}

/**
 * 把写好的临时文件「不覆盖」地落到 target：同名已在就换「名字 (2).ext」……，回实际落下的路径。
 * 占名必须是原子的：先 existsSync / uniqueDestination 选名、再 rename 不行——Windows 的 rename 会直接顶掉同名文件，
 * 两次并发写同一个名字（一秒内粘两张截图，名字只精确到秒）时两边都回成功、名字相同，前一份被静默覆盖。
 * 先试硬链接（原子、不复制、别人看不到写了一半的文件），撞名（EEXIST）就取下一个名字再试；文件系统不支持硬链接
 * （FAT / exFAT、部分网络盘）退到 copyFile(COPYFILE_EXCL)，同样撞名即失败。成功后删掉临时文件；失败时临时文件留给调用方清。
 * ops 只给单测注入。
 */
async function placeExclusive(tmp, target, { maxTries = 50, ops = fsp } = {}) {
  let linkable = true;
  for (let i = 0; i < maxTries; i += 1) {
    const candidate = uniqueDestination(target);
    try {
      if (linkable) {
        try { await ops.link(tmp, candidate); } catch (error) {
          if (error?.code === 'EEXIST') throw error;
          linkable = false;
          await ops.copyFile(tmp, candidate, fs.constants.COPYFILE_EXCL);
        }
      } else {
        await ops.copyFile(tmp, candidate, fs.constants.COPYFILE_EXCL);
      }
    } catch (error) {
      if (error?.code === 'EEXIST') continue;   // 选名到占名之间被别人抢先：换下一个名字
      throw error;
    }
    await ops.rm(tmp, { force: true }).catch(() => {});
    return candidate;
  }
  throw new Error(t('未找到可用的目标名称'));
}

/**
 * 覆盖写的最后一步：rename(tmp, target) 顶掉同名。Windows 上目标正被别的 rename 替换、或被杀毒 / 索引短暂打开时
 * 会报 EPERM / EACCES / EBUSY（实测两次并发覆盖同一个文件，五轮里有一轮报 EPERM）——短暂退避后重试几次。
 */
async function renameReplacing(tmp, target, { tries = 6, ops = fsp } = {}) {
  for (let i = 1; ; i += 1) {
    try { return await ops.rename(tmp, target); } catch (error) {
      if (i >= tries || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * i));
    }
  }
}

function locationIdForPath(root) {
  const normalized = fold(path.resolve(root));
  return `loc-${createHash('sha256').update(normalized).digest('hex').slice(0, 16)}`;
}

// 文件监听与索引的「噪声」路径（性能取舍，不是可见性取舍：直接列目录、点进去照常显示）。
// 2026-10-21 实测：库里 25 个 git worktree + agent 读源码（NTFS 开着「最后访问时间」，读也出 change 事件），
// 一秒上百个事件全来自 .claude/worktrees，主进程被打满。这些目录里的变化没人在界面上等着看。
//   · 段名命中 NOISY_SEGMENTS（任意层级）：依赖、虚拟环境、构建缓存、版本库内部；
//   · 段序列命中 NOISY_SEQUENCES：Claude Code 的 git worktree（.claude/worktrees/<名字>/…）。
const NOISY_SEGMENTS = new Set([
  '.git', 'node_modules', '.venv', 'venv', '__pycache__', '.next', '.cache', '.codex-work', '.scratch',
  '$RECYCLE.BIN', 'System Volume Information',
]);
const NOISY_SEQUENCES = [['.claude', 'worktrees']];

/** rel（'/' 或 '\' 分隔的相对路径）是否落在噪声目录里（含噪声目录自身）。 */
function isNoisyWorkspacePath(rel) {
  const parts = String(rel || '').split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    if (NOISY_SEGMENTS.has(parts[i])) return true;
    for (const seq of NOISY_SEQUENCES) {
      if (seq.every((name, j) => parts[i + j] === name)) return true;
    }
  }
  return false;
}

/** 是不是盘符根（'C:\'、'D:/'）或 UNC 共享根：这类位置不做整树递归监听。 */
function isDriveRoot(root) {
  const p = path.resolve(String(root || ''));
  if (/^[a-zA-Z]:[\\/]?$/.test(p)) return true;
  return /^\\\\[^\\]+\\[^\\]+\\?$/.test(p);
}

module.exports = {
  isInside,
  resolveUnderRoot,
  safeName,
  uniqueDestination,
  placeExclusive,
  renameReplacing,
  locationIdForPath,
  isNoisyWorkspacePath,
  isDriveRoot,
  NOISY_SEGMENTS,
};
