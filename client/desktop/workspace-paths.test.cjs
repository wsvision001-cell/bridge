'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  isInside,
  resolveUnderRoot,
  safeName,
  uniqueDestination,
  locationIdForPath,
} = require('./workspace-paths.cjs');

test('resolveUnderRoot keeps relative paths inside the authorized root', () => {
  const root = path.join(os.tmpdir(), 'bridge-native-workspace');
  const hit = resolveUnderRoot(root, 'docs/readme.md');
  assert.equal(hit.rel, 'docs/readme.md');
  assert.equal(isInside(root, hit.target), true);
  assert.throws(() => resolveUnderRoot(root, '../secret.txt'), /无效的「.」或「..」片段/);
  assert.throws(() => resolveUnderRoot(root, 'C:\\secret.txt'), /相对路径/);
  // 点开头的路径是普通内容，写也该放行（越界与 . / .. 仍拦）
  assert.equal(resolveUnderRoot(root, '.git/config', { writable: true }).rel, '.git/config');
  assert.throws(() => resolveUnderRoot(root, '../.git', { writable: true }), /无效的「.」或「..」片段/);
  assert.throws(() => resolveUnderRoot(root, '', { allowRoot: false }), /根目录/);
});

test('drive-root locations resolve children (C:\\ keeps its trailing separator)', () => {
  // path.resolve('C:\') 唯一会保留尾分隔符——isInside 拼 sep 不得双写，否则整盘位置进子目录必「路径越界」。
  const drive = path.parse(process.cwd()).root;   // 如 'C:\'
  assert.equal(isInside(drive, path.join(drive, 'adobeTemp')), true);
  assert.equal(isInside(drive, path.join(drive, 'a', 'b.txt')), true);
  const hit = resolveUnderRoot(drive, 'adobeTemp');
  assert.equal(hit.rel, 'adobeTemp');
  const deep = resolveUnderRoot(drive, 'adobeTemp/x.txt');
  assert.equal(deep.rel, 'adobeTemp/x.txt');
  // 非根位置行为不回归：仍然拦跳出
  assert.equal(isInside(path.join(drive, 'Users'), path.join(drive, 'UsersEvil')), false);
});

test('safeName enforces Windows file-name rules', () => {
  assert.equal(safeName('报告 2026.md'), '报告 2026.md');
  assert.throws(() => safeName('CON.txt'), /保留名称/);
  assert.throws(() => safeName('bad?.txt'), /不允许/);
  assert.throws(() => safeName('tail.'), /不允许/);
  assert.equal(safeName('.hidden'), '.hidden');       // 点开头是合法名字（资源管理器同款）
  assert.throws(() => safeName('..'), /不能为空/);
});

test('uniqueDestination preserves the extension and location IDs are stable', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-native-paths-'));
  const file = path.join(root, 'a.txt');
  fs.writeFileSync(file, 'x');
  assert.equal(uniqueDestination(file), path.join(root, 'a (2).txt'));
  assert.equal(locationIdForPath(root), locationIdForPath(path.resolve(root)));
  fs.rmSync(root, { recursive: true, force: true });
});

test('噪声路径：依赖、版本库、worktree 不进监听与索引；普通点目录与同名前缀不误伤', () => {
  const { isNoisyWorkspacePath, isDriveRoot } = require('./workspace-paths.cjs');
  for (const rel of [
    '.git/index', 'a/node_modules/x/y.js', 'proj/.venv/Lib/site.py', 'p/__pycache__/m.pyc',
    'bridge build/.claude/worktrees/x-1/src/a.mjs', '.claude/worktrees', '.codex-work/run/1.log',
    'w\\node_modules\\pkg\\index.js',
  ]) assert.equal(isNoisyWorkspacePath(rel), true, rel);
  for (const rel of [
    '', 'feedback.md', '.claude/settings.json', '.claude/worktree-notes.md', 'node_modules2/a',
    'attachments/Pasted image.png', '.gam/x.md', 'my-worktrees/a',
  ]) assert.equal(isNoisyWorkspacePath(rel), false, rel);
  assert.equal(isDriveRoot('C:\\'), true);
  assert.equal(isDriveRoot('D:'), true);
  assert.equal(isDriveRoot('\\\\nas\\share'), true);
  assert.equal(isDriveRoot(path.join(path.parse(process.cwd()).root, 'Users')), false);
});

test('placeExclusive：并发落同一个名字各占一个，内容互不覆盖，不留临时文件', async () => {
  const { placeExclusive } = require('./workspace-paths.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-place-'));
  try {
    const target = path.join(root, 'Pasted image.png');
    fs.writeFileSync(target, 'old');
    const tmps = ['A', 'B', 'C'].map((tag) => {
      const tmp = path.join(root, `.tmp-${tag}`);
      fs.writeFileSync(tmp, tag.repeat(1024));
      return tmp;
    });
    const placed = await Promise.all(tmps.map((tmp) => placeExclusive(tmp, target)));
    assert.equal(new Set(placed).size, 3, '三次各落一个名字');
    assert.equal(fs.readFileSync(target, 'utf8'), 'old', '已有文件不被顶掉');
    const contents = placed.map((p) => fs.readFileSync(p, 'utf8')[0]).sort().join('');
    assert.equal(contents, 'ABC');
    for (const tmp of tmps) assert.equal(fs.existsSync(tmp), false);
    for (const p of placed) assert.match(path.basename(p), /^Pasted image \(\d\)\.png$/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('placeExclusive：选名之后被别人抢先占了就换下一个；不支持硬链接的盘退到排他复制', async () => {
  const { placeExclusive } = require('./workspace-paths.cjs');
  const fsp = require('node:fs/promises');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-place-'));
  try {
    const target = path.join(root, 'a.png');
    // 模拟竞争：第一次 link 前，另一次写入恰好占下 a.png
    const tmp1 = path.join(root, '.t1');
    fs.writeFileSync(tmp1, 'mine');
    let raced = false;
    const racing = { ...fsp, link: async (src, dst) => {
      if (!raced) { raced = true; fs.writeFileSync(dst, 'theirs'); }
      return fsp.link(src, dst);
    } };
    const got1 = await placeExclusive(tmp1, target, { ops: racing });
    assert.equal(got1, path.join(root, 'a (2).png'));
    assert.equal(fs.readFileSync(target, 'utf8'), 'theirs');
    assert.equal(fs.readFileSync(got1, 'utf8'), 'mine');
    // FAT / exFAT：link 报 EPERM 之类 → copyFile(COPYFILE_EXCL)
    const tmp2 = path.join(root, '.t2');
    fs.writeFileSync(tmp2, 'copied');
    const calls = [];
    const noLinks = { ...fsp,
      link: async () => { const e = new Error('no hard links'); e.code = 'EPERM'; throw e; },
      copyFile: async (src, dst, mode) => { calls.push(mode); return fsp.copyFile(src, dst, mode); } };
    const got2 = await placeExclusive(tmp2, target, { ops: noLinks });
    assert.equal(got2, path.join(root, 'a (3).png'));
    assert.equal(fs.readFileSync(got2, 'utf8'), 'copied');
    assert.deepEqual(calls, [fs.constants.COPYFILE_EXCL]);
    assert.equal(fs.existsSync(tmp2), false);
    // 别的错误（目录没了等）原样抛，不吞
    const tmp3 = path.join(root, '.t3');
    fs.writeFileSync(tmp3, 'x');
    await assert.rejects(placeExclusive(tmp3, path.join(root, 'gone', 'b.png')), /ENOENT/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('renameReplacing：Windows 上目标被占的 EPERM / EBUSY 退避重试，别的错误与重试用尽原样抛', async () => {
  const { renameReplacing } = require('./workspace-paths.cjs');
  let n = 0;
  const flaky = { rename: async () => { n += 1; if (n < 3) { const e = new Error('busy'); e.code = n === 1 ? 'EPERM' : 'EBUSY'; throw e; } } };
  await renameReplacing('a', 'b', { ops: flaky });
  assert.equal(n, 3);
  let m = 0;
  const gone = { rename: async () => { m += 1; const e = new Error('gone'); e.code = 'ENOENT'; throw e; } };
  await assert.rejects(renameReplacing('a', 'b', { ops: gone }), /gone/);
  assert.equal(m, 1, 'ENOENT 不重试');
  let k = 0;
  const stuck = { rename: async () => { k += 1; const e = new Error('locked'); e.code = 'EACCES'; throw e; } };
  await assert.rejects(renameReplacing('a', 'b', { ops: stuck, tries: 3 }), /locked/);
  assert.equal(k, 3);
});
