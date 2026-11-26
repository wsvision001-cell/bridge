import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePath, formatPath, normalizeRules, translatePath, ruleFitsDevice, winSegOk, posixSegOk, within } from './paths.mjs';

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

test('ruleFitsDevice：主机按 id 或名字（名字不分大小写）', () => {
  const [all, byName, byId] = table([
    { server: 'D:\\a', mac: '/Volumes/a' },
    { server: 'D:\\b', mac: '/Volumes/b', device: 'macbook' },
    { server: 'D:\\c', mac: '/Volumes/c', device: 'd-123456' },
  ]);
  const dev = { id: 'd-123456', name: 'MacBook' };
  const host = { byName: true };
  assert.equal(ruleFitsDevice(all, null, host), true);
  assert.equal(ruleFitsDevice(byName, dev, host), true);
  assert.equal(ruleFitsDevice(byId, dev, host), true);
  assert.equal(ruleFitsDevice(byName, { id: 'd-999999', name: 'mini' }, host), false);
  assert.equal(ruleFitsDevice(byName, null, host), false);
});

test('ruleFitsDevice：缺省（成员）只认设备 id，同名设备拿不到', () => {
  const [all, byName, byId] = table([
    { server: 'D:\\a', mac: '/Volumes/a' },
    { server: 'D:\\b', mac: '/Volumes/b', device: 'MacBook' },
    { server: 'D:\\c', mac: '/Volumes/c', device: 'd-123456' },
  ]);
  const twin = { id: 'd-777777', name: 'macbook' };
  assert.equal(ruleFitsDevice(all, twin), true);
  assert.equal(ruleFitsDevice(byName, twin), false);
  assert.equal(ruleFitsDevice(byName, { id: 'd-777777', name: 'MacBook' }, { byName: false }), false);
  assert.equal(ruleFitsDevice(byId, { id: 'd-123456', name: 'whatever' }), true);
});

// ── 越界：换算结果在目标系统的语义下不能跑出规则的前缀 ──

const SHARE = table([{ server: 'C:\\data\\users\\X', mac: '/Volumes/X' }]);

test('Mac → Windows：段里带反斜杠的 ..\\ 不能借道退出共享目录', () => {
  for (const evil of ['/Volumes/X/..\\..\\..\\secret', '/Volumes/X/a/..\\..\\b', '/Volumes/X/..\\', '/Volumes/X/a\\b']) {
    const r = translatePath(evil, SHARE);
    assert.equal(r.ok, false, evil);
    assert.equal(r.reason, 'invalid', evil);
  }
  assert.equal(translatePath('/Volumes/X/..\\..\\secret', SHARE, { to: 'server' }).reason, 'invalid');
});

test('Mac → Windows：冒号、Windows 非法字符、结尾点或空格、设备名一律 invalid', () => {
  for (const evil of ['/Volumes/X/C:', '/Volumes/X/a:stream', '/Volumes/X/a*b', '/Volumes/X/a?', '/Volumes/X/a"b', '/Volumes/X/a<b', '/Volumes/X/a|b',
    // 整条输入两头的空白会先去掉，所以结尾带空格的段后面再跟一段
    '/Volumes/X/.. /secret', '/Volumes/X/.../secret', '/Volumes/X/. /a', '/Volumes/X/a.', '/Volumes/X/a /b', '/Volumes/X/a/... ',
    '/Volumes/X/nul', '/Volumes/X/NUL.txt', '/Volumes/X/con', '/Volumes/X/Aux .log', '/Volumes/X/com1', '/Volumes/X/LPT9.x', '/Volumes/X/com\u00b9', '/Volumes/X/CONIN$',
    '/Volumes/X/a\tb']) {
    const r = translatePath(evil, SHARE);
    assert.equal(r.ok, false, evil);
    assert.equal(r.reason, 'invalid', evil);
  }
  // 正常的名字照常换：点开头、中间有点、含空格、长得像设备名但不是
  for (const [mac, server] of [
    ['/Volumes/X/.git/config', 'C:\\data\\users\\X\\.git\\config'],
    ['/Volumes/X/a.b.c/d e', 'C:\\data\\users\\X\\a.b.c\\d e'],
    ['/Volumes/X/console/nullable/com10', 'C:\\data\\users\\X\\console\\nullable\\com10'],
    ['/Volumes/X/ 前导空格', 'C:\\data\\users\\X\\ 前导空格'],
  ]) assert.equal(translatePath(mac, SHARE).result, server, mac);
});

test('Windows → Mac：Windows 一侧不可能存在的段（.. 加空格、a:b、设备名）不收', () => {
  // Windows 会把「..  」当成「..」：照字面换成 /Volumes/X/..  /y 就把共享外面的位置说成了共享里面
  for (const evil of ['C:\\data\\users\\X\\..  \\..\\y', 'C:\\data\\users\\X\\a.\\b', 'C:\\data\\users\\X\\a:b', 'C:\\data\\users\\X\\nul', 'C:\\data\\users\\X\\a?b']) {
    const r = translatePath(evil, SHARE);
    assert.equal(r.ok, false, evil);
    assert.equal(r.reason, 'invalid', evil);
  }
  assert.equal(translatePath('C:\\data\\users\\X\\a\\..\\b', SHARE).result, '/Volumes/X/b');
});

test('posixSegOk / winSegOk', () => {
  for (const ok of ['a', '.a', 'a.b', '中文 名', 'a\\b', 'a:b']) assert.equal(posixSegOk(ok), true, ok);
  for (const bad of ['', '.', '..', 'a/b', 'a\0b', null]) assert.equal(posixSegOk(bad), false, String(bad));
  for (const ok of ['a', '.a', 'a.b', '中文 名', ' a', 'com10', 'conx']) assert.equal(winSegOk(ok), true, ok);
  for (const bad of ['', '.', '..', '...', '.. ', 'a.', 'a ', 'a\\b', 'a/b', 'a:b', 'nul', 'Nul.txt', 'con ', 'lpt1', null]) assert.equal(winSegOk(bad), false, String(bad));
});

test('纵深防御 within：按目标系统规范化后必须在前缀之内', () => {
  assert.equal(within('C:\\data\\users\\X', 'C:\\data\\users\\X\\..\\..\\..\\secret', 'drive'), false);
  assert.equal(within('C:\\data\\users\\X', 'C:\\data\\users\\X2\\a', 'drive'), false);
  assert.equal(within('C:\\data\\users\\X', 'c:\\DATA\\users\\x\\a', 'drive'), true);
  assert.equal(within('C:\\data\\users\\X', 'C:\\data\\users\\X', 'drive'), true);
  assert.equal(within('D:\\', 'D:\\a', 'drive'), true);
  assert.equal(within('\\\\nas\\share', '\\\\nas\\share', 'unc'), true);
  assert.equal(within('\\\\nas\\share', '\\\\nas\\share2\\a', 'unc'), false);
  assert.equal(within('/Volumes/X', '/Volumes/X/../Y', 'posix'), false);
  assert.equal(within('/Volumes/X', '/Volumes/X/a', 'posix'), true);
});

test('\\\\?\\ 前缀：只在后面是盘符或 UNC\\ 时剥掉，否则 invalid；那种写法里有 . / .. 也不收', () => {
  assert.deepEqual(parsePath('\\\\?\\D:\\x'), { kind: 'drive', root: 'D:', segs: ['x'] });
  assert.deepEqual(parsePath('\\\\?\\UNC\\nas\\share\\x'), { kind: 'unc', host: 'nas', share: 'share', segs: ['x'] });
  const rules = table([{ server: 'D:\\', mac: '/Volumes/d' }]);
  for (const bad of ['\\\\?\\Volume{0000}\\x', '\\\\?\\GLOBALROOT\\Device\\x', '\\\\?\\', '\\\\?\\x', '\\\\?\\D:\\a\\..\\b', '\\\\?\\UNC\\nas\\share\\.\\x', '\\\\?\\UNC\\nas']) {
    assert.equal(parsePath(bad), null, bad);
    assert.equal(translatePath(bad, rules).reason, 'invalid', bad);
  }
});

test('UNC：共享名不许是 . / ..，主机名也不许', () => {
  for (const bad of ['\\\\nas\\..\\x', '\\\\nas\\.\\x', '//nas/../x', '\\\\nas\\share.\\x', '\\\\..\\share\\x']) assert.equal(parsePath(bad), null, bad);
  const rules = table([{ server: '\\\\nas\\share', mac: '/Volumes/share' }]);
  assert.equal(translatePath('\\\\nas\\..\\share\\a', rules).reason, 'invalid');
});

test('// 开头：能配上 Mac 前缀或 to=server 时按 POSIX，否则仍当 UNC', () => {
  const rules = table([
    { server: '\\\\nas\\share', mac: '/Volumes/share' },
    { server: 'D:\\work', mac: '/Volumes/work' },
  ]);
  let r = translatePath('//Volumes/share/a', rules);
  assert.equal(r.ok, true);
  assert.equal(r.to, 'server');
  assert.equal(r.result, '\\\\nas\\share\\a');
  assert.equal(r.input, '/Volumes/share/a');
  assert.equal(translatePath('//Volumes//work///a/', rules).result, 'D:\\work\\a');
  assert.equal(translatePath('//volumes/work/a', rules, { to: 'server' }).result, 'D:\\work\\a');
  // 配不上 Mac 前缀：照旧当正斜杠写的 UNC
  r = translatePath('//nas/share/docs', rules);
  assert.equal(r.to, 'mac');
  assert.equal(r.result, '/Volumes/share/docs');
  // to=server 而又配不上：没有对应
  assert.equal(translatePath('//Users/me', rules, { to: 'server' }).reason, 'no-match');
  // to=mac：当 UNC
  assert.equal(translatePath('//Volumes/share/a', rules, { to: 'mac' }).reason, 'no-match');
  // POSIX 读法也照样挡越界
  assert.equal(translatePath('//Volumes/share/..\\..\\x', rules).reason, 'invalid');
  // 规则的 Mac 一侧写成 // 开头也认
  assert.equal(table([{ server: 'D:\\w', mac: '//Volumes/w' }])[0].mac.segs.join('/'), 'Volumes/w');
});

test('既有性质不回退：大小写、NFC/NFD、末尾分隔符、最长前缀、整段匹配', () => {
  const rules = table([
    { server: 'D:\\work', mac: '/Volumes/work' },
    { server: 'D:\\work\\Caf\u00e9', mac: '/Volumes/cafe' },
  ]);
  assert.equal(translatePath('d:/WORK/caf\u00e9/a/', rules).result, '/Volumes/cafe/a');
  assert.equal(translatePath('/VOLUMES/cafe/Cafe\u0301/', rules).result, 'D:\\work\\Caf\u00e9\\Caf\u00e9');
  assert.equal(translatePath('/Volumes/work/Cafe\u0301', rules).result, 'D:\\work\\Caf\u00e9');
  assert.equal(translatePath('D:\\work2\\a', rules).reason, 'no-match');
  assert.equal(translatePath('/Volumes/work2/a', rules).reason, 'no-match');
  assert.equal(translatePath('D:\\work\\', rules).result, '/Volumes/work');
});
