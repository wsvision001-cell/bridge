'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const mm = require('./mac-mounts.cjs');

// ---- 样例：mount 输出（设计稿 §8.7，复制自己用，不引用别的包） ----
const MOUNT_OUT = [
  '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
  '//admin@nas._smb._tcp.local/Projects on /Volumes/Projects (smbfs, nodev, nosuid, mounted by me)',
  '//WORKGROUP;me@192.0.2.6/My%20Share on /Volumes/My Share (smbfs, nodev, nosuid, mounted by me)',
  '//me@nas/Projects on /Volumes/Projects-1 (smbfs, nodev, nosuid, mounted by me)',
  '//me@srv/data/sub/dir on /Users/me/mnt/data (smbfs, nodev, nosuid, mounted by me)',
  'map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)',
  '',
].join('\n');

// ---- 样例：sharing -l（结构按已知输出形态手写，抹掉了真实名字；真机输出以 B 包验证为准） ----
const SHARING_OUT = [
  'List of Share Points',
  '',
  'name:\t\tbridge-ws',
  'path:\t\t/Volumes/SSD/bridge-ws',
  'afp:\t\t{',
  '\tname:\t\tbridge-ws',
  '\tshared:\t\t0',
  '\tguest access:\t0',
  '}',
  'smb:\t\t{',
  '\tname:\t\tbridge-ws',
  '\tshared:\t\t1',
  '\tguest access:\t0',
  '}',
  'ftp:\t\t{',
  '\tname:\t\tbridge-ws',
  '\tshared:\t\t0',
  '}',
  '',
  'name:\t\tOnlyAfp',
  'path:\t\t/Users/me/OnlyAfp',
  'afp:\t\t{',
  '\tname:\t\tOnlyAfp',
  '\tshared:\t\t1',
  '}',
  'smb:\t\t{',
  '\tname:\t\tOnlyAfp',
  '\tshared:\t\t0',
  '}',
  '',
  'name:\t\tSecond Share',
  'path:\t\t/Users/me/Second Share',
  'smb:',
  '\tname:\t\tSecond Share',
  '\tshared:\t\t1',
  '',
].join('\n');

const DSCL_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>dsAttrTypeNative:directory_path</key>
	<array>
		<string>/Volumes/SSD/bridge-ws</string>
	</array>
	<key>dsAttrTypeNative:smb_name</key>
	<array>
		<string>bridge-ws</string>
	</array>
	<key>dsAttrTypeNative:smb_shared</key>
	<array>
		<string>1</string>
	</array>
</dict>
</plist>`;

// ---- 解析 ----

test('parseMount：设计稿样例逐条对上，非 smbfs 忽略，用户名与域不出现', () => {
  const rows = mm.parseMount(MOUNT_OUT);
  assert.deepEqual(rows, [
    { host: 'nas._smb._tcp.local', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects' },
    { host: '192.0.2.6', share: 'My Share', sub: '', mountPoint: '/Volumes/My Share' },
    { host: 'nas', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects-1' },
    { host: 'srv', share: 'data', sub: 'sub/dir', mountPoint: '/Users/me/mnt/data' },
  ]);
  const flat = JSON.stringify(rows);
  for (const secret of ['admin', 'WORKGROUP', 'me@']) assert.ok(!flat.includes(secret), secret);
});

test('parseMount：端口、方括号 IPv6、没有用户的写法，坏行跳过', () => {
  const rows = mm.parseMount([
    '//u@host:445/s on /Volumes/s (smbfs, nodev)',
    '//u@[2001:db8::20]/v6 on /Volumes/v6 (smbfs)',
    '//guest@h/%E4%B8%AD%E6%96%87 on /Volumes/中文 (smbfs, nodev)',
    '//h/plain on /Volumes/plain (smbfs, nodev)',
    '//h on /Volumes/x (smbfs)',
    'garbage line',
    '//h/%ZZ on /Volumes/bad (smbfs)',
  ].join('\n'));
  assert.deepEqual(rows.map((r) => [r.host, r.share, r.mountPoint]), [
    ['host', 's', '/Volumes/s'],
    ['2001:db8::20', 'v6', '/Volumes/v6'],
    ['h', '中文', '/Volumes/中文'],
    ['h', 'plain', '/Volumes/plain'],
    ['h', '%ZZ', '/Volumes/bad'],
  ]);
});

test('parseMount：非字符串回空；结果全部 NFC', () => {
  assert.deepEqual(mm.parseMount(null), []);
  const decomposed = 'é';   // é 的分解写法
  const [r] = mm.parseMount(`//h/${encodeURIComponent(decomposed)} on /Volumes/${decomposed} (smbfs)`);
  assert.equal(r.share, 'é');
  assert.equal(r.mountPoint, '/Volumes/é');
});

test('bonjourHost：去掉 ._smb._tcp，别的原样', () => {
  assert.equal(mm.bonjourHost('nas._smb._tcp.local'), 'nas.local');
  assert.equal(mm.bonjourHost('NAS._SMB._TCP.local'), 'NAS.local');
  assert.equal(mm.bonjourHost('nas.local'), 'nas.local');
  assert.equal(mm.bonjourHost('192.0.2.6'), '192.0.2.6');
});

test('parseSharingList：只收开了 SMB 的，AFP-only 与 shared:0 不收，名字取 smb 的', () => {
  assert.deepEqual(mm.parseSharingList(SHARING_OUT), [
    { name: 'bridge-ws', path: '/Volumes/SSD/bridge-ws' },
    { name: 'Second Share', path: '/Users/me/Second Share' },
  ]);
  assert.deepEqual(mm.parseSharingList(''), []);
  assert.deepEqual(mm.parseSharingList('No share points exist.\n'), []);
  assert.deepEqual(mm.parseSharingList(null), []);
});

test('parseSharingList：smb 段里的名字和目录名不同时用 smb 名', () => {
  const text = ['name:\t\tFolder', 'path:\t\t/Users/me/Folder', 'smb:\t\t{', '\tname:\t\tAlias', '\tshared:\t\t1', '}', ''].join('\n');
  assert.deepEqual(mm.parseSharingList(text), [{ name: 'Alias', path: '/Users/me/Folder' }]);
});

test('parseDsclSharePoint：取 directory_path / smb_name，关闭的与缺路径的回 null', () => {
  assert.deepEqual(mm.parseDsclSharePoint(DSCL_PLIST), { name: 'bridge-ws', path: '/Volumes/SSD/bridge-ws' });
  assert.equal(mm.parseDsclSharePoint(DSCL_PLIST.replace('<string>1</string>', '<string>0</string>')), null);
  // 没有 smb_shared 键：有 smb_name 就当作开着
  const noShared = DSCL_PLIST.replace(/\t<key>dsAttrTypeNative:smb_shared<\/key>\s*<array>\s*<string>1<\/string>\s*<\/array>\n/, '');
  assert.deepEqual(mm.parseDsclSharePoint(noShared), { name: 'bridge-ws', path: '/Volumes/SSD/bridge-ws' });
  assert.equal(mm.parseDsclSharePoint(DSCL_PLIST.replace(/<key>dsAttrTypeNative:directory_path[\s\S]*?<\/array>/, '')), null);
  assert.equal(mm.parseDsclSharePoint('not a plist'), null);
  // XML 转义
  assert.equal(mm.parseDsclSharePoint(DSCL_PLIST.replace('/Volumes/SSD/bridge-ws', '/Volumes/A &amp; B')).path, '/Volumes/A & B');
});

test('parseDefaultsValue：单值、带引号、数组', () => {
  assert.equal(mm.parseDefaultsValue('MACMINI\n'), 'MACMINI');
  assert.equal(mm.parseDefaultsValue('"MAC MINI"\n'), 'MAC MINI');
  assert.deepEqual(mm.parseDefaultsValue('(\n    smb,\n    "a b"\n)\n'), ['smb', 'a b']);
  assert.deepEqual(mm.parseDefaultsValue('(\n)\n'), []);
  assert.equal(mm.parseDefaultsValue(''), null);
  assert.equal(mm.parseDefaultsValue(null), null);
});

// ---- 采集 ----

const key = (file, args) => [file, ...args].join(' ');
function makeRun(table, calls = []) {
  return async (file, args) => {
    const k = key(file, args);
    calls.push(k);
    if (!(k in table)) throw Object.assign(new Error('未准备这条命令 ' + k), { code: 127 });
    const v = table[k];
    if (v instanceof Error) throw v;
    return v;
  };
}
const exitErr = (code, stderr = '') => Object.assign(new Error('Command failed'), { code, stderr });

const OS = {
  hostname: () => 'Mac-mini',
  networkInterfaces: () => ({
    lo0: [{ address: '127.0.0.1', internal: true }, { address: '::1', internal: true }],
    en0: [
      { address: '192.0.2.20', internal: false },
      { address: 'fe80::1%en0', internal: false },
      { address: '2001:db8::20', internal: false },
      { address: '169.254.7.7', internal: false },
      { address: '127.0.0.2', internal: false },
    ],
  }),
};
const DNS = { lookup: async (host) => (host === 'nas.local' || host === 'nas' ? [{ address: '192.0.2.6', family: 4 }] : (() => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }); })()) };
function fakeNet(outcome) {
  return {
    createConnection() {
      const s = new EventEmitter();
      s.destroy = () => {};
      s.setTimeout = () => s;
      setImmediate(() => (outcome === 'connect' ? s.emit('connect') : s.emit('error', Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }))));
      return s;
    },
  };
}

const TABLE = {
  '/sbin/mount ': MOUNT_OUT,
  '/usr/sbin/sharing -l': SHARING_OUT,
  '/usr/sbin/scutil --get LocalHostName': 'Mac-mini\n',
  '/usr/sbin/scutil --get ComputerName': 'Mac mini 的电脑\n',
  '/usr/bin/defaults read /Library/Preferences/SystemConfiguration/com.apple.smb.server NetBIOSName': 'MACMINI\n',
};
const norm = (t) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k.trim(), v]));

test('collectReport：完整采集，字段符合设计稿 §8.3', async () => {
  const report = await mm.collectReport({ run: makeRun(norm(TABLE)), os: OS, dns: DNS, net: fakeNet('connect'), version: '2026.11.26.1315', platform: 'darwin' });
  assert.equal(report.v, 1);
  assert.deepEqual(report.client, { version: '2026.11.26.1315' });
  assert.deepEqual(report.host.names, ['Mac-mini', 'Mac-mini.local']);
  assert.equal(report.host.netbios, 'MACMINI');
  assert.deepEqual(report.host.addrs, ['192.0.2.20', '2001:db8::20']);
  assert.deepEqual(report.fileSharing, { on: true });
  assert.deepEqual(report.shares, [
    { name: 'bridge-ws', path: '/Volumes/SSD/bridge-ws' },
    { name: 'Second Share', path: '/Users/me/Second Share' },
  ]);
  assert.deepEqual(report.mounts, [
    { host: 'nas.local', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects', addrs: ['192.0.2.6'] },
    { host: '192.0.2.6', share: 'My Share', sub: '', mountPoint: '/Volumes/My Share', addrs: ['192.0.2.6'] },
    { host: 'nas', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects-1', addrs: ['192.0.2.6'] },
    { host: 'srv', share: 'data', sub: 'sub/dir', mountPoint: '/Users/me/mnt/data', addrs: [] },
  ]);
  // srv 解析失败：记成一条 dns 错误，不影响其它字段
  assert.deepEqual(report.errors.map((e) => e.source), ['dns']);
  const flat = JSON.stringify(report);
  for (const secret of ['admin', 'WORKGROUP', 'me@']) assert.ok(!flat.includes(secret), secret);
  assert.ok(!flat.includes('127.0.0.2') && !flat.includes('169.254') && !flat.includes('fe80'));
});

test('collectReport：445 连不上算 on:false，没给 net 就是 null', async () => {
  const run = makeRun(norm(TABLE));
  const off = await mm.collectReport({ run, os: OS, dns: DNS, net: fakeNet('refuse'), version: '1', platform: 'darwin' });
  assert.deepEqual(off.fileSharing, { on: false });
  const unknown = await mm.collectReport({ run, os: OS, dns: DNS, net: null, version: '1', platform: 'darwin' });
  assert.deepEqual(unknown.fileSharing, { on: null });
});

test('collectReport：run 抛错只在 errors 里记一条，其余字段照常；sharing 失败退到 dscl', async () => {
  const table = norm({
    ...TABLE,
    '/sbin/mount ': exitErr(1),
    '/usr/sbin/sharing -l': exitErr(1),
    '/usr/bin/dscl . -list /SharePoints': 'bridge-ws\n',
    '/usr/bin/dscl -plist . -read /SharePoints/bridge-ws': DSCL_PLIST,
    '/usr/sbin/scutil --get ComputerName': Object.assign(new Error('x'), { killed: true, code: null }),
  });
  const report = await mm.collectReport({ run: makeRun(table), os: OS, dns: DNS, net: fakeNet('connect'), version: '1', platform: 'darwin' });
  assert.deepEqual(report.mounts, []);
  assert.deepEqual(report.shares, [{ name: 'bridge-ws', path: '/Volumes/SSD/bridge-ws' }]);
  assert.deepEqual(report.host.names, ['Mac-mini', 'Mac-mini.local']);
  const by = Object.fromEntries(report.errors.map((e) => [e.source, e.message]));
  assert.equal(by.mount, 'mount 退出码 1');
  assert.equal(by.sharing, 'sharing -l 退出码 1');
  assert.equal(by.hostname, 'scutil 超时');
  for (const e of report.errors) assert.ok(e.message.length <= 200);
});

test('collectReport：全部命令都失败也不抛，netbios 键不存在不算错误', async () => {
  const run = async () => { throw exitErr(1, 'The domain/default pair of (x, NetBIOSName) does not exist'); };
  const report = await mm.collectReport({ run, os: OS, dns: DNS, net: fakeNet('refuse'), version: '1', platform: 'darwin' });
  assert.equal(report.v, 1);
  assert.deepEqual(report.shares, []);
  assert.deepEqual(report.mounts, []);
  assert.equal(report.host.netbios, undefined);
  assert.ok(!report.errors.some((e) => e.source === 'netbios'));
  assert.ok(report.errors.length <= 8);
});

test('collectReport：数量与长度上限，整体不超过 32 KB', async () => {
  const lines = [];
  for (let i = 0; i < 100; i++) lines.push(`//u@h${i}/${'s'.repeat(250)}${i} on /Volumes/${'m'.repeat(900)}${i} (smbfs)`);
  const shareLines = [];
  for (let i = 0; i < 100; i++) shareLines.push(`name:\t\tn${i}`, `path:\t\t/p/${'x'.repeat(900)}${i}`, 'smb:\t\t{', `\tname:\t\tn${i}`, '\tshared:\t\t1', '}', '');
  const many = {
    interfaces: Object.fromEntries([['en0', Array.from({ length: 40 }, (_, i) => ({ address: `198.51.100.${i + 1}`, internal: false }))]]),
  };
  const table = norm({ ...TABLE, '/sbin/mount ': lines.join('\n'), '/usr/sbin/sharing -l': shareLines.join('\n') });
  const report = await mm.collectReport({
    run: makeRun(table), os: { hostname: OS.hostname, networkInterfaces: () => many.interfaces }, dns: { lookup: async () => [{ address: '192.0.2.9' }] }, net: fakeNet('connect'), version: '1', platform: 'darwin',
  });
  assert.ok(report.mounts.length <= 64);
  assert.ok(report.shares.length <= 64);
  assert.ok(report.host.addrs.length <= 16);
  assert.ok(Buffer.byteLength(JSON.stringify(report)) <= 32 * 1024);
});

test('collectReport：非 darwin 回 null，而且不调 run', async () => {
  let called = 0;
  const run = async () => { called++; return ''; };
  for (const platform of ['win32', 'linux']) {
    assert.equal(await mm.collectReport({ run, os: OS, dns: DNS, net: fakeNet('connect'), version: '1', platform }), null);
  }
  assert.equal(called, 0);
});

test('defaultRun：只收绝对路径', async () => {
  await assert.rejects(() => mm.defaultRun('mount', []), /绝对路径/);
});

// ---- 自动挂载用到的解析（设计稿 §8.7 样例 4、5） ----

// 真机形态的 sharing -l（抹掉真实名字）：smb 节缩进一个 tab，节里的键缩进「4 个空格加 2 个 tab」，没有 afp 节
const REAL_SHARING = [
  '\t\t\tList of Share Points',
  'name:\t\t“X”的公共文件夹',
  'path:\t\t/Users/x/Public',
  '\tsmb:\t{',
  '    \t\tname:\t“X”的公共文件夹',
  '    \t\tshared:\t1',
  '    \t\tguest access:\t1',
  '    \t\tread-only:\t0',
  '    \t\tsealed:\t0',
  '\t}',
  '',
].join('\n');

test('parseSharingList：真机形态（smb 节缩进一个 tab、节内键缩进混用）能解析出来', () => {
  assert.deepEqual(mm.parseSharingList(REAL_SHARING), [{ name: '“X”的公共文件夹', path: '/Users/x/Public' }]);
});

test('parseSharingList：真机形态下 shared:0 不收；只开 AFP 不收；节里缩进混用的多条记录互不串', () => {
  const off = REAL_SHARING.replace('shared:\t1', 'shared:\t0');
  assert.deepEqual(mm.parseSharingList(off), []);
  const two = [
    'name:\t\tA', 'path:\t\t/Users/x/A',
    '\tafp:\t{', '    \t\tname:\tA', '    \t\tshared:\t1', '\t}',
    '\tsmb:\t{', '    \t\tname:\tA', '    \t\tshared:\t0', '\t}',
    '',
    'name:\t\tB', 'path:\t\t/Users/x/B',
    '\tsmb:\t{', '    \t\tname:\tB-smb', '    \t\tshared:\t1', '\t}',
    '',
  ].join('\n');
  assert.deepEqual(mm.parseSharingList(two), [{ name: 'B-smb', path: '/Users/x/B' }]);
  // 节外的 shared 不能被当成 smb 的：afp 节里的 shared:1 不算
  const afpOnly = ['name:\t\tA', 'path:\t\t/Users/x/A', '\tafp:\t{', '    \t\tshared:\t1', '\t}', ''].join('\n');
  assert.deepEqual(mm.parseSharingList(afpOnly), []);
});

const SAMPLE_MOUNT = [
  '//u@nas._smb._tcp.local/Projects on /Volumes/Projects (smbfs, nodev, nosuid, mounted by me)',
  '//bridge-member@nas/Projects/bridge-users/alice-7k3m on /Volumes/alice-7k3m (smbfs, nodev, nosuid, mounted by me)',
  '//bridge-member@nas.local/Projects/bridge-users/alice-7k3m on /Volumes/alice-7k3m-1 (smbfs, nodev, nosuid, mounted by me)',
  '//x@192.0.2.6/Other on /Volumes/Other (smbfs, nodev, nosuid, mounted by someoneelse)',
].join('\n');

test('parseMount：传入当前用户名时每行带 byMe，不传就没有这个键，用户名本身不进结果', () => {
  const rows = mm.parseMount(SAMPLE_MOUNT, { me: 'me' });
  assert.deepEqual(rows.map((r) => r.byMe), [true, true, true, false]);
  assert.equal(rows[1].sub, 'bridge-users/alice-7k3m');
  assert.ok(!JSON.stringify(rows).includes('someoneelse'));
  assert.ok(!('byMe' in mm.parseMount(SAMPLE_MOUNT)[0]));
});

test('parseMount：includeUser:true 时保留 SMB 挂载用户名（仅客户端内存核验用）；collectReport 绝不上报用户名', async () => {
  const rows = mm.parseMount(MOUNT_OUT + '//plain/Share on /Volumes/Share (smbfs, nodev, mounted by me)\n', { me: 'me', includeUser: true });
  assert.deepEqual(rows.map((r) => r.user || ''), ['admin', 'WORKGROUP;me', 'me', 'me', '']);
  assert.ok(!('user' in rows[4]), '没有 user@ 时不带 user 字段');
  const table = norm({ ...TABLE, '/sbin/mount ': SAMPLE_MOUNT });
  const report = await mm.collectReport({ run: makeRun(table), os: OS, dns: DNS, net: fakeNet('connect'), version: '1', platform: 'darwin' });
  assert.ok(!JSON.stringify(report).includes('bridge-member'), '上报给服务端绝不能带用户名');
  assert.ok(report.mounts.every((m) => !('user' in m)));
});

test('collectReport：不上报 byMe', async () => {
  const table = norm({ ...TABLE, '/sbin/mount ': SAMPLE_MOUNT });
  const report = await mm.collectReport({ run: makeRun(table), os: OS, dns: DNS, net: fakeNet('connect'), version: '1', platform: 'darwin' });
  assert.ok(report.mounts.length > 0);
  assert.ok(!JSON.stringify(report).includes('byMe'));
});

test('hostAliases：名字、去掉 Bonjour 后缀、第一个标签、解析出的地址，全部小写去重', () => {
  assert.deepEqual(mm.hostAliases('NAS._smb._tcp.local', ['192.0.2.6']).sort(), ['192.0.2.6', 'nas', 'nas.local']);
  assert.deepEqual(mm.hostAliases('192.0.2.6', []), ['192.0.2.6']);
  assert.deepEqual(mm.hostAliases('nas', ['::ffff:192.0.2.6', '192.0.2.6']).sort(), ['192.0.2.6', 'nas']);
});

test('findMounts：别名相交 + 共享名与子路径相等（不分大小写、NFC）才算同一个源', () => {
  const rows = mm.parseMount(SAMPLE_MOUNT, { me: 'me' });
  const aliasesOf = (h) => mm.hostAliases(h, h.startsWith('nas') ? ['192.0.2.6'] : []);
  const member = { hosts: ['nas', 'nas.local', '192.0.2.6'], share: 'projects', path: 'Bridge-Users/Alice-7k3m' };
  const hit = mm.findMounts(rows, member, aliasesOf);
  assert.deepEqual(hit.map((r) => r.mountPoint), ['/Volumes/alice-7k3m', '/Volumes/alice-7k3m-1']);
  const admin = { hosts: ['nas'], share: 'Projects', path: '' };
  assert.deepEqual(mm.findMounts(rows, admin, aliasesOf).map((r) => r.mountPoint), ['/Volumes/Projects']);
  // 只有 IP 对得上也算（Other 是 192.0.2.6 上的另一个共享，名字不同所以不算）
  assert.deepEqual(mm.findMounts(rows, { hosts: ['192.0.2.6'], share: 'Other', path: '' }, aliasesOf).map((r) => r.mountPoint), ['/Volumes/Other']);
  assert.deepEqual(mm.findMounts(rows, { hosts: ['elsewhere'], share: 'Projects', path: '' }, aliasesOf), []);
  // NFC：分解写法与合成写法等价
  const nfd = [{ host: 'nas', share: 'é', sub: '', mountPoint: '/Volumes/é', byMe: true }];
  assert.equal(mm.findMounts(nfd, { hosts: ['nas'], share: 'é', path: '' }, aliasesOf).length, 1);
});

// ---- 全部挂载点的表（探针确认「这个路径真的在一个已挂载的卷上」用） ----

test('parseMountTable：不限文件系统，回 [{ mountPoint, fstype }]；挂载点里的空格与括号照常保留', () => {
  const text = [
    '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
    '//me@nas/Projects on /Volumes/Projects (smbfs, nodev, nosuid, mounted by me)',
    '//me@nas/My%20Share on /Volumes/My Share (1) (smbfs, nodev, nosuid, mounted by me)',
    '/dev/disk5s2 on /Volumes/SSD (apfs, local, journaled)',
    'map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)',
    'garbage line',
    '',
  ].join('\n');
  assert.deepEqual(mm.parseMountTable(text), [
    { mountPoint: '/', fstype: 'apfs' },
    { mountPoint: '/Volumes/Projects', fstype: 'smbfs' },
    { mountPoint: '/Volumes/My Share (1)', fstype: 'smbfs' },
    { mountPoint: '/Volumes/SSD', fstype: 'apfs' },
    { mountPoint: '/System/Volumes/Data/home', fstype: 'autofs' },
  ]);
  assert.deepEqual(mm.parseMountTable(null), []);
});

test('mountOwning：取最长的挂载点前缀（按整段比较，不分大小写）；没有就回 null', () => {
  const table = [
    { mountPoint: '/', fstype: 'apfs' }, { mountPoint: '/Volumes/Projects', fstype: 'smbfs' }, { mountPoint: '/Volumes/SSD', fstype: 'apfs' },
  ];
  assert.equal(mm.mountOwning('/Volumes/Projects/a/b', table).fstype, 'smbfs');
  assert.equal(mm.mountOwning('/Volumes/projects', table).fstype, 'smbfs');
  assert.equal(mm.mountOwning('/Volumes/Projects-1/x', table).mountPoint, '/');
  assert.equal(mm.mountOwning('/Volumes/Stub/x', table).mountPoint, '/');
  assert.equal(mm.mountOwning('/Volumes/Stub/x', [{ mountPoint: '/Volumes/Projects', fstype: 'smbfs' }]), null);
  assert.equal(mm.mountOwning('/etc', []), null);
});

test('mountTable：只跑 /sbin/mount 一条命令；失败时抛出，由调用方当成「没挂载」', async () => {
  const calls = [];
  const rows = await mm.mountTable({ run: async (file, args) => { calls.push([file, args]); return '/dev/disk3s1s1 on / (apfs, local)\n'; } });
  assert.deepEqual(calls, [['/sbin/mount', []]]);
  assert.deepEqual(rows, [{ mountPoint: '/', fstype: 'apfs' }]);
  await assert.rejects(() => mm.mountTable({ run: async () => { throw new Error('boom'); } }));
});
