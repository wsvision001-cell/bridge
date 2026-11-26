import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeReport, cleanAddr } from './mac-report.mjs';

// 样例照抄设计契约里的上报
const SAMPLE = {
  v: 1,
  client: { version: '1.0.0' },
  host: { names: ['Mac-mini', 'Mac-mini.local'], netbios: 'MACMINI', addrs: ['192.0.2.20', '2001:db8::20'] },
  fileSharing: { on: true },
  shares: [{ name: 'bridge-ws', path: '/Volumes/SSD/bridge-ws' }],
  mounts: [
    { host: 'nas', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects', addrs: ['192.0.2.6'] },
    { host: 'nas.local', share: 'Projects', sub: '', mountPoint: '/Volumes/Projects-1', addrs: ['192.0.2.6'] },
  ],
  errors: [{ source: 'sharing', message: 'sharing -l 退出码 1' }],
};

test('契约样例原样通过', () => {
  const r = sanitizeReport(SAMPLE);
  assert.deepEqual(r.report, {
    client: { version: '1.0.0' },
    host: { names: ['Mac-mini', 'Mac-mini.local'], netbios: 'MACMINI', addrs: ['192.0.2.20', '2001:db8::20'] },
    fileSharing: { on: true },
    shares: SAMPLE.shares,
    mounts: SAMPLE.mounts,
    errors: SAMPLE.errors,
  });
});

test('v 不是 1 回 bad-version；不是对象回 bad-report', () => {
  assert.equal(sanitizeReport({ ...SAMPLE, v: 2 }).code, 'bad-version');
  assert.equal(sanitizeReport({}).code, 'bad-version');
  assert.equal(sanitizeReport(null).code, 'bad-report');
  assert.equal(sanitizeReport([1]).code, 'bad-report');
  assert.equal(sanitizeReport('x').code, 'bad-report');
});

test('超过上限的条目截断，超长字符串截断', () => {
  const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
  const r = sanitizeReport({
    v: 1,
    host: { names: many(20, (i) => 'n' + i), addrs: many(40, (i) => `198.51.100.${i}`), netbios: 'ABCDEFGHIJKLMNOPQRSTUV' },
    shares: many(100, (i) => ({ name: 's' + i, path: '/x/' + i })),
    mounts: many(100, (i) => ({ host: 'h', share: 's' + i, mountPoint: '/Volumes/s' + i, addrs: many(20, (j) => `203.0.113.${j}`) })),
    errors: many(20, () => ({ source: 'mount', message: 'm'.repeat(500) })),
  });
  const x = r.report;
  assert.equal(x.host.names.length, 8);
  assert.equal(x.host.addrs.length, 16);
  assert.equal(x.host.netbios.length, 15);
  assert.equal(x.shares.length, 64);
  assert.equal(x.mounts.length, 64);
  assert.equal(x.mounts[0].addrs.length, 8);
  assert.equal(x.errors.length, 8);
  assert.equal(x.errors[0].message.length, 200);
  const long = sanitizeReport({ v: 1, shares: [{ name: 'n'.repeat(400), path: '/' + 'p'.repeat(2000) }] }).report.shares[0];
  assert.equal(long.name.length, 255);
  assert.equal(long.path.length, 1024);
});

test('类型不对的条目丢掉，其余保留', () => {
  const r = sanitizeReport({
    v: 1,
    host: { names: ['ok', 5, null, { a: 1 }, ''], addrs: ['192.0.2.1', 'not-ip', 7] },
    fileSharing: { on: 'yes' },
    shares: [{ name: 'a', path: '/a' }, { name: 'b', path: 'relative' }, { name: 3, path: '/c' }, 'str', null],
    mounts: [{ host: 'h', share: 's', mountPoint: '/Volumes/s' }, { host: 'h', share: 's', mountPoint: 'rel' }, { share: 's', mountPoint: '/v' }, 42],
    errors: [{ source: 'sharing', message: 'a' }, { source: 'whatever', message: 'b' }, { source: 'mount' }, 'x'],
  });
  assert.deepEqual(r.report.host.names, ['ok']);
  assert.deepEqual(r.report.host.addrs, ['192.0.2.1']);
  assert.equal(r.report.fileSharing.on, null);
  assert.deepEqual(r.report.shares, [{ name: 'a', path: '/a' }]);
  assert.equal(r.report.mounts.length, 1);
  assert.deepEqual(r.report.errors, [{ source: 'sharing', message: 'a' }, { source: 'unknown', message: 'b' }]);
  assert.deepEqual(sanitizeReport({ v: 1 }).report.shares, []);
});

test('挂载主机里残留的 user@ 和 域; 会被去掉，带路径分隔符的整条丢掉', () => {
  const r = sanitizeReport({
    v: 1,
    mounts: [
      { host: 'me@nas', share: 'P', mountPoint: '/Volumes/P' },
      { host: 'WORKGROUP;me@192.0.2.6', share: 'Q', mountPoint: '/Volumes/Q' },
      { host: 'a/b', share: 'R', mountPoint: '/Volumes/R' },
    ],
  });
  assert.deepEqual(r.report.mounts.map((m) => m.host), ['nas', '192.0.2.6']);
  assert.doesNotMatch(JSON.stringify(r.report), /me@|WORKGROUP/);
});

test('字符串统一 NFC，控制字符去掉；sub 去掉开头的斜杠', () => {
  const r = sanitizeReport({ v: 1, shares: [{ name: 'é\u0000x', path: '/a\nb' }], mounts: [{ host: 'h', share: 's', sub: '/sub/dir', mountPoint: '/v' }] });
  assert.equal(r.report.shares[0].name, 'éx');
  assert.equal(r.report.shares[0].path, '/ab');
  assert.equal(r.report.mounts[0].sub, 'sub/dir');
});

test('cleanAddr：去 zone、还原 IPv4 映射地址、丢回环和 link-local', () => {
  assert.equal(cleanAddr('fe80::1%en0'), '');
  assert.equal(cleanAddr('::ffff:192.0.2.7'), '192.0.2.7');
  assert.equal(cleanAddr('2001:DB8::A'), '2001:db8::a');
  assert.equal(cleanAddr('127.0.0.1'), '');
  assert.equal(cleanAddr('169.254.3.4'), '');
  assert.equal(cleanAddr('::1'), '');
  assert.equal(cleanAddr('nas.local'), '');
});
