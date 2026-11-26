import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePath, formatPath, normalizeRules, translatePath, ruleFitsDevice } from './paths.mjs';

const table = (rows) => normalizeRules(rows).rules;

test('parsePath：盘符、UNC、posix，正反斜杠与长路径前缀', () => {
  assert.deepEqual(parsePath('d:\\Work\\a'), { kind: 'drive', root: 'D:', segs: ['Work', 'a'] });
  assert.deepEqual(parsePath('D:/Work/a/'), { kind: 'drive', root: 'D:', segs: ['Work', 'a'] });
  assert.deepEqual(parsePath('D:'), { kind: 'drive', root: 'D:', segs: [] });
  assert.deepEqual(parsePath('\\\\nas\\share\\x'), { kind: 'unc', host: 'nas', share: 'share', segs: ['x'] });
  assert.deepEqual(parsePath('//nas/share/x/'), { kind: 'unc', host: 'nas', share: 'share', segs: ['x'] });
  assert.deepEqual(parsePath('\\\\?\\UNC\\nas\\share\\x'), { kind: 'unc', host: 'nas', share: 'share', segs: ['x'] });
  assert.deepEqual(parsePath('\\\\?\\D:\\x'), { kind: 'drive', root: 'D:', segs: ['x'] });
  assert.deepEqual(parsePath('/Volumes/share//x/'), { kind: 'posix', segs: ['Volumes', 'share', 'x'] });
  assert.deepEqual(parsePath('"D:\\带 空格\\a"'), { kind: 'drive', root: 'D:', segs: ['带 空格', 'a'] });
});

test('parsePath：相对路径、只有主机名、空串、控制字符都不收', () => {
  for (const bad of ['', '   ', 'work\\a', 'D:work', '\\\\nas', '\\\\nas\\', 'Volumes/share', 'a\nb', null, 42]) {
    assert.equal(parsePath(bad), null, JSON.stringify(bad));
  }
});

test('parsePath：.. 退不出根，也就借不了别的规则的前缀', () => {
  assert.deepEqual(parsePath('D:\\share\\..\\other').segs, ['other']);
  assert.deepEqual(parsePath('D:\\..\\..\\x').segs, ['x']);
  assert.deepEqual(parsePath('/Volumes/share/../../etc').segs, ['etc']);
});

test('formatPath：拼回去', () => {
  assert.equal(formatPath(parsePath('d:/a/b')), 'D:\\a\\b');
  assert.equal(formatPath(parsePath('D:\\')), 'D:\\');
  assert.equal(formatPath(parsePath('//nas/share')), '\\\\nas\\share');
  assert.equal(formatPath(parsePath('/Volumes/share/')), '/Volumes/share');
});

test('normalizeRules：坏的跳过并说明是第几条', () => {
  const { rules, problems } = normalizeRules([
    { server: 'D:\\work', mac: '/Volumes/work' },
    { server: 'work', mac: '/Volumes/x' },
    { server: 'D:\\a', mac: 'Volumes/a' },
    { server: 'D:\\b', mac: '/' },
    { server: '\\\\nas\\share', mac: '/Volumes/share', device: ' MacBook ', note: '家里 NAS' },
  ]);
  assert.equal(rules.length, 2);
  assert.equal(rules[1].device, 'MacBook');
  assert.equal(rules[1].n, 5);
  assert.equal(problems.length, 3);
  assert.match(problems[0], /^第 2 条/);
  assert.deepEqual(normalizeRules(undefined), { rules: [], problems: [] });
});

test('服务端 → Mac：大小写不敏感、正反斜杠、末尾分隔符、剩余部分原样保留', () => {
  const rules = table([{ server: 'D:\\Work\\', mac: '/Volumes/Work/' }]);
  for (const p of ['D:\\Work\\项目 一\\a.txt', 'd:/work/项目 一/a.txt', 'D:\\WORK\\项目 一\\a.txt\\']) {
    const r = translatePath(p, rules);
    assert.equal(r.ok, true, p);
    assert.equal(r.to, 'mac');
    assert.equal(r.result, '/Volumes/Work/项目 一/a.txt');
  }
  assert.equal(translatePath('D:\\Work', rules).result, '/Volumes/Work');
});

test('整段匹配：D:\\work2 不算 D:\\work 的子目录', () => {
  const rules = table([{ server: 'D:\\work', mac: '/Volumes/work' }]);
  const r = translatePath('D:\\work2\\a', rules);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-match');
});

test('UNC：主机名与共享名不分大小写；别的共享、别的盘都对不上', () => {
  const rules = table([{ server: '\\\\NAS\\Share', mac: '/Volumes/share' }]);
  assert.equal(translatePath('\\\\nas\\share\\docs\\报告.docx', rules).result, '/Volumes/share/docs/报告.docx');
  assert.equal(translatePath('//nas/SHARE/docs', rules).result, '/Volumes/share/docs');
  assert.equal(translatePath('\\\\nas\\other\\docs', rules).ok, false);
  assert.equal(translatePath('\\\\nas2\\share\\docs', rules).ok, false);
  assert.equal(translatePath('E:\\share\\docs', rules).ok, false);
});

test('最长前缀优先，与规则先后无关', () => {
  const rules = table([
    { server: 'D:\\data', mac: '/Volumes/data' },
    { server: 'D:\\data\\media', mac: '/Volumes/media' },
  ]);
  assert.equal(translatePath('D:\\data\\media\\a.mp4', rules).result, '/Volumes/media/a.mp4');
  assert.equal(translatePath('D:\\data\\docs\\a.md', rules).result, '/Volumes/data/docs/a.md');
  assert.equal(translatePath('/Volumes/media/a.mp4', rules).result, 'D:\\data\\media\\a.mp4');
});

test('Mac → 服务端：自动判断方向，Mac 一侧不分大小写', () => {
  const rules = table([
    { server: '\\\\nas\\share', mac: '/Volumes/share' },
    { server: 'D:\\work', mac: '/Volumes/work' },
  ]);
  const r = translatePath('/volumes/Share/项目/b c.txt', rules);
  assert.equal(r.ok, true);
  assert.equal(r.to, 'server');
  assert.equal(r.result, '\\\\nas\\share\\项目\\b c.txt');
  assert.equal(r.rule.server, '\\\\nas\\share');
  assert.equal(translatePath('/Volumes/work', rules, { to: 'server' }).result, 'D:\\work');
  const miss = translatePath('/Users/me/Desktop', rules);
  assert.equal(miss.ok, false);
  assert.equal(miss.reason, 'no-match');
});

test('指定方向与路径样子不符：明确返回没有对应', () => {
  const rules = table([{ server: 'D:\\work', mac: '/Volumes/work' }]);
  assert.equal(translatePath('D:\\work\\a', rules, { to: 'server' }).ok, false);
  assert.equal(translatePath('/Volumes/work/a', rules, { to: 'mac' }).ok, false);
});

test('不是绝对路径：invalid', () => {
  const r = translatePath('work\\a', table([{ server: 'D:\\work', mac: '/Volumes/work' }]));
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'invalid');
});

test('NFC 与 NFD 写法的同一个名字算同一段', () => {
  const nfd = '/Volumes/share/Cafe\u0301';
  const rules = table([{ server: 'D:\\share\\Caf\u00e9', mac: '/Volumes/share/Caf\u00e9' }]);
  assert.equal(translatePath(nfd, rules).result, 'D:\\share\\Caf\u00e9');
});

test('Linux 服务端（posix 一侧）区分大小写', () => {
  const rules = table([{ server: '/srv/Share', mac: '/Volumes/share' }]);
  assert.equal(translatePath('/srv/Share/a', rules).result, '/Volumes/share/a');
  assert.equal(translatePath('/srv/share/a', rules).ok, false);
});

test('同一前缀写给不同设备：写了设备的优先，另一台的结果放进 others', () => {
  const rules = table([
    { server: 'D:\\work', mac: '/Volumes/work' },
    { server: 'D:\\work', mac: '/Volumes/work-1', device: 'mini' },
  ]);
  const r = translatePath('D:\\work\\a', rules);
  assert.equal(r.result, '/Volumes/work-1/a');
  assert.equal(r.rule.device, 'mini');
  assert.deepEqual(r.others.map((o) => o.result), ['/Volumes/work/a']);
});

test('ruleFitsDevice：按 id 或名字（名字不分大小写）', () => {
  const [all, byName, byId] = table([
    { server: 'D:\\a', mac: '/Volumes/a' },
    { server: 'D:\\b', mac: '/Volumes/b', device: 'macbook' },
    { server: 'D:\\c', mac: '/Volumes/c', device: 'd-123456' },
  ]);
  const dev = { id: 'd-123456', name: 'MacBook' };
  assert.equal(ruleFitsDevice(all, null), true);
  assert.equal(ruleFitsDevice(byName, dev), true);
  assert.equal(ruleFitsDevice(byId, dev), true);
  assert.equal(ruleFitsDevice(byName, { id: 'd-999999', name: 'mini' }), false);
  assert.equal(ruleFitsDevice(byName, null), false);
});
