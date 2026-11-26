import test from 'node:test';
import assert from 'node:assert/strict';
import { listDrives, listDirs, parentOf, candidates, MAX_DIRS, isHiddenName } from './browse.mjs';

const ent = (name, kind = 'dir') => ({ name, isDirectory: () => kind === 'dir', isSymbolicLink: () => kind === 'link' });

test('listDirs：只列文件夹（含符号链接），过滤 $ 开头和系统目录，按名字排序', async () => {
  const fs = { readdir: async () => [ent('b'), ent('a.txt', 'file'), ent('$Recycle.Bin'), ent('System Volume Information'), ent('$hidden'), ent('Config.Msi'), ent('A'), ent('nas', 'link'), ent('项目')] };
  const r = await listDirs('E:\\', { fs });
  assert.equal(r.ok, true);
  assert.equal(r.path, 'E:\\');
  assert.equal(r.parent, '');
  assert.deepEqual(r.dirs.map((d) => d.name), ['A', 'b', 'nas', '项目']);
  assert.deepEqual(r.dirs.find((d) => d.name === 'nas'), { name: 'nas', path: 'E:\\nas', link: true });
  assert.equal(r.dirs[0].path, 'E:\\A');
  assert.equal(r.truncated, false);
});

test('listDirs：最多 300 条，超了标记 truncated', async () => {
  const fs = { readdir: async () => Array.from({ length: 400 }, (_, i) => ent('d' + String(i).padStart(3, '0'))) };
  const r = await listDirs('\\\\nas\\share\\x', { fs });
  assert.equal(r.dirs.length, MAX_DIRS);
  assert.equal(r.truncated, true);
  assert.equal(r.parent, '\\\\nas\\share');
});

test('listDirs：不是绝对路径、读不了、超时都给 code，不抛', async () => {
  assert.equal((await listDirs('rel\\x', { fs: {} })).code, 'invalid');
  assert.equal((await listDirs('/Volumes/x', { fs: {} })).code, 'invalid');
  const enoent = (await listDirs('E:\\x', { fs: { readdir: async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); } } }));
  assert.equal(enoent.code, 'not-found');
  assert.equal((await listDirs('E:\\x', { fs: { readdir: async () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } } })).code, 'unreadable');
  const slow = await listDirs('E:\\x', { fs: { readdir: () => new Promise(() => {}) }, limit: async () => { throw Object.assign(new Error('t'), { code: 'ETIMEOUT' }); } });
  assert.equal(slow.code, 'timeout');
});

test('parentOf：盘根和 UNC 共享根的上一级是盘符列表（空串）', () => {
  assert.equal(parentOf('E:\\a\\b'), 'E:\\a');
  assert.equal(parentOf('E:\\a'), 'E:\\');
  assert.equal(parentOf('E:\\'), '');
  assert.equal(parentOf('\\\\nas\\s\\x'), '\\\\nas\\s');
  assert.equal(parentOf('\\\\nas\\s'), '');
  assert.equal(parentOf('garbage'), '');
});

test('listDrives：只列存在的盘符', async () => {
  const fs = { stat: async (p) => { if (/^[CE]:/.test(p)) return {}; throw new Error('no'); } };
  assert.deepEqual(await listDrives({ fs, limit: (f) => f(), netUse: async () => [] }), [{ path: 'C:\\', name: 'C:' }, { path: 'E:\\', name: 'E:' }]);
});

test('listDrives：只有映射盘（net use 里有的）才走 SMB 限流器；几个断连的映射盘挂着，不拖累靠后的本机盘符', async () => {
  const { createLimiter } = await import('./locate.mjs');
  const hang = () => new Promise(() => {});
  const mapped = ['D:', 'E:', 'F:'];
  const fs = { stat: async (p) => { if (mapped.includes(p.slice(0, 2))) return hang(); if (/^[CZ]:/.test(p)) return {}; throw new Error('no'); } };
  // 与真实的 limitUnc 同样的形状：并发 2、队列 32；24 个盘符一股脑塞进去时，靠后的盘符在排队阶段就超时消失
  const limit = createLimiter(2, 32);
  const got = await listDrives({ fs, limit, statMs: 80, netUse: async () => mapped.map((drive) => ({ drive, unc: '\\\\nas\\s' })) });
  assert.deepEqual(got.map((d) => d.name), ['C:', 'Z:'], '本机盘符都在，断连的映射盘（挂死）不在');
  // 映射盘通的话照样列出来
  const ok = await listDrives({ fs: { stat: async () => ({}) }, limit: createLimiter(2, 32), letters: ['C', 'Y'], statMs: 80, netUse: async () => [{ drive: 'Y:', unc: '\\\\nas\\s' }] });
  assert.deepEqual(ok.map((d) => d.name), ['C:', 'Y:']);
  // 查不到 net use：保守起见全部走限流器（老行为）
  const all = await listDrives({ fs: { stat: async () => ({}) }, limit: createLimiter(2, 32), letters: ['C', 'D'], statMs: 80, netUse: async () => { throw new Error('x'); } });
  assert.deepEqual(all.map((d) => d.name), ['C:', 'D:']);
});

test('isHiddenName', () => {
  assert.equal(isHiddenName('$x'), true);
  assert.equal(isHiddenName('system volume information'), true);
  assert.equal(isHiddenName('work'), false);
});

test('candidates：项目、盘根符号链接、映射盘、本机共享；只留通得到网络的，去重', async () => {
  const net = { 'E:\\proj-nas': { kind: 'unc', uncText: '\\\\nas\\s\\p', via: 'symlink' }, 'E:\\nas-projects': { kind: 'unc', uncText: '\\\\nas\\s', via: 'symlink' }, 'D:\\local': { kind: 'local' } };
  const locate = async (p) => net[p] || { kind: 'local' };
  const fs = { readdir: async (p) => (p === 'E:\\' ? [ent('nas-projects', 'link'), ent('plain'), ent('$x', 'link')] : []) };
  const seenWho = [];
  const ops = { call: async (name, args, opts) => { seenWho.push(opts?.who); return { projects: [{ id: 1, name: 'P1', path: 'E:\\proj-nas' }, { id: 2, name: 'Local', path: 'D:\\local' }, { id: 3, name: 'Tmp', path: 'E:\\proj-nas', temporary: true }, { id: 4, name: 'NoPath' }] }; } };
  const list = await candidates({
    ops, who: { kind: 'admin' }, locate, fs, limit: (f) => f(),
    listDrives: async () => [{ path: 'E:\\', name: 'E:' }],
    netUse: async () => [{ drive: 'Z:', unc: '\\\\nas\\data' }],
    regShares: async () => [{ name: 'work', path: 'D:\\work' }, { name: 'C$', path: 'C:\\' }],
  });
  assert.deepEqual(seenWho, [{ kind: 'admin' }]);
  assert.deepEqual(list.map((c) => c.path), ['E:\\proj-nas', 'E:\\nas-projects', 'Z:\\', 'D:\\work']);
  assert.equal(list[0].source, 'project');
  assert.equal(list[1].source, 'link');
  assert.equal(list[2].uncText, '\\\\nas\\data');
  assert.equal(list[3].source, 'share');
});

test('candidates：各来源出错都不抛', async () => {
  const boom = async () => { throw new Error('x'); };
  const list = await candidates({ ops: { call: boom }, locate: boom, fs: { readdir: boom }, limit: (f) => f(), listDrives: boom, netUse: boom, regShares: boom });
  assert.deepEqual(list, []);
});
