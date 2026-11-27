import test from 'node:test';
import assert from 'node:assert/strict';
import { aliases, hostsMatch, suffixInfo, pairOne, explain, MESSAGES, macSideIssues, normAddr } from './pairing.mjs';
import { normalizeRules } from './paths.mjs';

const SERVER = { names: ['SRV'], addrs: ['192.0.2.5'] };
const DEVICE = { id: 'd-mac001', name: 'MacBook', online: true };
const REPORT = {
  client: { version: '1' },
  host: { names: ['Mac-mini', 'Mac-mini.local'], netbios: 'MACMINI', addrs: ['192.0.2.20', '2001:db8::20'] },
  fileSharing: { on: true },
  shares: [{ name: 'bridge-ws', path: '/Volumes/SSD/bridge-ws' }],
  mounts: [
    { host: 'nas', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects', addrs: ['192.0.2.6'] },
    { host: '192.0.2.6', share: 'My Share', sub: '', mountPoint: '/Volumes/My Share', addrs: [] },
    { host: 'srv', share: 'data', sub: 'sub/dir', mountPoint: '/Users/me/mnt/data', addrs: [] },
    { host: 'srv.local', share: 'proj', sub: '', mountPoint: '/Volumes/proj', addrs: ['192.0.2.5'] },
  ],
  errors: [],
};
const unc = (host, share, segs = [], extra = {}) => ({
  input: 'x', kind: 'unc', unc: { host, share, segs }, uncText: `\\\\${host}\\${share}`, via: 'symlink', chain: [], reachable: true, hostAddrs: [], ...extra,
});
const pair = (located, over = {}) => pairOne({ located, report: REPORT, device: DEVICE, server: SERVER, ...over });

test('aliases / hostsMatch：名字、.local、大小写、Bonjour 服务名、第一个标签', () => {
  const m = (a, b) => hostsMatch(aliases(a), aliases(b));
  assert.equal(m('NAS', 'nas'), true);
  assert.equal(m('nas', 'nas.local'), true);
  assert.equal(m('NAS.Example.com', 'nas'), true);
  assert.equal(m('nas._smb._tcp.local', 'nas'), true);
  assert.equal(m('nas', 'other'), false);
  assert.equal(m('nas.', 'NAS'), true);
});

test('hostsMatch：NetBIOS 名 15 字符截断、IP 写法和名字写法靠 addrs 对上', () => {
  const longName = 'a-very-long-computer-name';
  assert.equal(hostsMatch(aliases(longName), aliases(longName.slice(0, 15))), true);
  assert.equal(hostsMatch(aliases('short-name'), aliases('short-nam')), false);
  assert.equal(hostsMatch(aliases('x', [], 'MACMINI'), aliases('macmini.local')), true);
  // 一边写名字（带解析出的地址），另一边写 IP
  assert.equal(hostsMatch(aliases('nas', ['192.0.2.6']), aliases('192.0.2.6')), true);
  assert.equal(hostsMatch(aliases('nas', ['192.0.2.6']), aliases('192.0.2.7')), false);
  assert.equal(hostsMatch(aliases('a', ['::ffff:192.0.2.6']), aliases('b', ['192.0.2.6%en0'])), true);
  assert.equal(normAddr('fe80::1%en0'), 'fe80::1');
});

test('情况 A：第三方主机，找主机和共享都对得上的挂载，挂载点 + 余下各段', () => {
  const r = pair(unc('NAS', 'projects', ['p1', 'src']));
  assert.deepEqual(r, { ok: true, case: 'A', via: 'mount', mountPoint: '/Volumes/Projects', mac: '/Volumes/Projects/p1/src' });
  // 共享名带空格、主机写 IP
  assert.equal(pair(unc('192.0.2.6', 'my share')).mac, '/Volumes/My Share');
  // 服务端写的是名字，Mac 挂的是 IP：靠解析出的地址对上
  assert.equal(pair(unc('nas2', 'My Share', [], { hostAddrs: ['192.0.2.6'] })).mac, '/Volumes/My Share');
});

test('情况 B：主机就是这台 Mac，用 Mac 自己共享的本地路径', () => {
  assert.deepEqual(pair(unc('mac-mini.local', 'bridge-ws', ['demo'])), { ok: true, case: 'B', via: 'share', mac: '/Volumes/SSD/bridge-ws/demo' });
  assert.equal(pair(unc('MACMINI', 'BRIDGE-WS')).mac, '/Volumes/SSD/bridge-ws');
  // 写 IP 也行
  assert.equal(pair(unc('192.0.2.20', 'bridge-ws', ['a'])).mac, '/Volumes/SSD/bridge-ws/a');
});

test('情况 C：服务端本机共享，挂载的主机要对上服务端自己', () => {
  const l = { ...unc('SRV', 'proj', ['a']), kind: 'server-share', via: 'server-share', hostAddrs: ['192.0.2.5'] };
  assert.deepEqual(pair(l), { ok: true, case: 'C', via: 'mount', mountPoint: '/Volumes/proj', mac: '/Volumes/proj/a' });
  // 用 UNC 直接写服务端名字，也按服务端本机处理
  assert.equal(pair(unc('srv', 'proj')).case, 'C');
});

test('sub 前缀：在里面就去掉 sub，不在里面回 sub-outside', () => {
  assert.equal(pair(unc('srv', 'data', ['sub', 'dir', 'x', 'y'])).mac, '/Users/me/mnt/data/x/y');
  assert.equal(pair(unc('srv', 'data', ['sub', 'dir'])).mac, '/Users/me/mnt/data');
  const r = pair(unc('srv', 'data', ['other']));
  assert.equal(r.code, 'sub-outside');
  assert.match(r.message, /sub\/dir/);
});

test('配不上的原因码：每个都有中文 message 和 hint', () => {
  const codes = {
    invalid: pair({ kind: 'invalid', code: 'invalid' }),
    'not-network': pair({ kind: 'local', code: 'not-network' }),
    'mapped-other-session': pair({ kind: 'invalid', code: 'mapped-other-session' }),
    'not-found': pair({ kind: 'invalid', code: 'not-found' }),
    'device-offline': pair(unc('nas', 'Projects'), { device: { ...DEVICE, online: false } }),
    'no-report': pair(unc('nas', 'Projects'), { report: null }),
    'not-mounted': pair(unc('nas', 'Nothing')),
    'host-ambiguous': pair(unc('other-host', 'Projects')),
    'mac-share-missing': pair(unc('mac-mini', 'missing')),
    'mac-sharing-off': pair(unc('mac-mini', 'bridge-ws'), { report: { ...REPORT, fileSharing: { on: false } } }),
    'server-unreachable': pair(unc('nas', 'Projects', [], { reachable: false, code: 'server-unreachable' })),
    'target-missing': pair(unc('nas', 'Projects', ['old-folder'], { reachable: false, code: 'target-missing' })),
    'target-denied': pair(unc('nas', 'Projects', ['secret-folder'], { reachable: false, code: 'target-denied' })),
  };
  for (const [code, r] of Object.entries(codes)) {
    assert.equal(r.ok, false, code);
    assert.equal(r.code, code);
    assert.ok(r.message && /[\u4e00-\u9fa5]/.test(r.message), code + ' message');
    assert.ok(r.hint && /[\u4e00-\u9fa5]/.test(r.hint), code + ' hint');
  }
  assert.match(codes['not-mounted'].hint, /smb:\/\/nas\/Nothing/);
  assert.match(codes['host-ambiguous'].message, /\/\/nas\/Projects/);
  assert.match(codes['mac-share-missing'].message, /bridge-ws/);
  assert.match(codes['server-unreachable'].message, /\\\\nas\\Projects/);
  assert.match(codes['target-missing'].message, /NAS 能连上，但没有这个文件夹（可能被改名或删了）/);
  assert.match(codes['target-missing'].hint, /重新选择|修正/);
  assert.match(codes['target-denied'].message, /NAS 能连上，但服务端没有权限读这个文件夹/);
  assert.match(codes['target-denied'].hint, /权限/);
  // 每个码都登记了说明
  for (const code of ['report-stale', 'mount-suffixed', 'mount-duplicate', 'sub-outside', 'not-host-device', 'open-failed']) assert.ok(MESSAGES[code], code);
  assert.equal(explain('mystery', {}, '兜底').message, '兜底');
});

test('Mac 没开文件共享：即使共享列表里还有，情况 B 也回 mac-sharing-off', () => {
  const r = pair(unc('mac-mini', 'bridge-ws'), { report: { ...REPORT, fileSharing: { on: false } } });
  assert.equal(r.code, 'mac-sharing-off');
  // 查不出（null）不拦
  assert.equal(pair(unc('mac-mini', 'bridge-ws'), { report: { ...REPORT, fileSharing: { on: null } } }).ok, true);
});

test('X-1：只有 /Volumes/<共享>-<数字> 且共享名对得上才算', () => {
  assert.deepEqual(suffixInfo('/Volumes/Projects-1', 'Projects'), { suffixed: true, base: 'Projects', n: 1 });
  assert.equal(suffixInfo('/Volumes/projects-12', 'Projects').suffixed, true);
  assert.equal(suffixInfo('/Volumes/Projects', 'Projects').suffixed, false);
  assert.equal(suffixInfo('/Volumes/Other-1', 'Projects').suffixed, false);
  assert.equal(suffixInfo('/Users/me/Projects-1', 'Projects').suffixed, false);
  assert.equal(suffixInfo('/Volumes/Proj-ects-3', 'Proj-ects').suffixed, true);
});

test('只挂成了 X-1：不自动保存，说明原因', () => {
  const rep = { ...REPORT, mounts: [{ host: 'nas', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects-1', addrs: [] }] };
  const r = pair(unc('nas', 'Projects', ['a']), { report: rep });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'mount-suffixed');
  assert.match(r.message, /\/Volumes\/Projects-1/);
  assert.match(r.hint, /推出/);
});

test('同一共享挂了两处（含 X-1）：mount-suffixed 加 mount-duplicate，列出所有挂载点', () => {
  const rep = {
    ...REPORT,
    mounts: [
      { host: 'nas._smb._tcp.local', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects', addrs: [] },
      { host: 'nas', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects-1', addrs: [] },
    ],
  };
  const r = pair(unc('nas', 'Projects'), { report: rep });
  assert.equal(r.code, 'mount-suffixed');
  assert.deepEqual(r.also, ['mount-duplicate']);
  assert.deepEqual(r.mountPoints, ['/Volumes/Projects', '/Volumes/Projects-1']);
  // 两处都不是 X-1 写法：只判重复
  const rep2 = { ...rep, mounts: [rep.mounts[0], { ...rep.mounts[1], mountPoint: '/Users/me/p2' }] };
  const r2 = pair(unc('nas', 'Projects'), { report: rep2 });
  assert.equal(r2.code, 'mount-duplicate');
  assert.match(r2.message, /\/Users\/me\/p2/);
});

test('macSideIssues：自动配对行的 Mac 路径不在上报的挂载或共享里就报', () => {
  const { rules } = normalizeRules([
    { server: 'E:\\a', mac: '/Volumes/Projects/a', device: 'd-mac001', note: '自动配对' },
    { server: 'E:\\b', mac: '/Volumes/Gone/b', device: 'd-mac001', note: '自动配对（UNC 写法）' },
    { server: 'E:\\c', mac: '/Volumes/Gone/c', device: 'd-mac001', note: '手填' },
    { server: 'E:\\d', mac: '/Volumes/Gone/d', device: 'd-other', note: '自动配对' },
    { server: 'E:\\e', mac: '/Volumes/SSD/bridge-ws/e', device: 'd-mac001', note: '自动配对' },
  ]);
  const issues = macSideIssues(rules, 'd-mac001', REPORT);
  assert.equal(issues.length, 1);
  assert.match(issues[0], /E:\\b/);
  assert.deepEqual(macSideIssues(rules, 'd-mac001', null), []);
});
