'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const netfs = require('./mac-netfs.cjs');

const PW = 'p</script>`x' + String.fromCharCode(0x2028) + 'y' + String.fromCharCode(0x2029) + '"\\\' $z中文';

// 取出脚本里的配置字面量
function cfgOf(script) {
  const line = script.split('\n').find((l) => l.trim().startsWith('var cfg = '));
  assert.ok(line, '脚本里没有配置字面量');
  return { line, cfg: JSON.parse(line.trim().slice('var cfg = '.length).replace(/;$/, '')) };
}

// 在假的 JXA 环境里跑脚本：记录 NetFSMountURLSync 收到的参数，回指定的 rc
function runScript(script, { rc = 0, throwOnImport = false, throwOnMount = false } = {}) {
  const seen = { imports: [], call: null };
  const dict = () => { const entries = {}; return { entries, setObjectForKey(v, k) { entries[k] = v; } }; };
  const $ = Object.assign((v) => v, {
    NSMutableDictionary: { get dictionary() { return dict(); } },
    NSNumber: { numberWithBool: (b) => b },
    NSURL: { URLWithString: (s) => ({ url: s }), fileURLWithPath: (s) => ({ path: s }) },
    NetFSMountURLSync(url, mp, user, pass, open, mnt, out) {
      if (throwOnMount) throw new Error('boom');
      seen.call = { url: url.url, mountPath: mp.path, user, pass, open: open.entries, mnt: mnt.entries };
      out[0] = ['/Volumes/x'];
      return rc;
    },
  });
  const ObjC = { import(name) { if (throwOnImport) throw new Error('no ' + name); seen.imports.push(name); }, castRefToObject: (x) => x, deepUnwrap: (x) => x };
  const context = vm.createContext({ $, ObjC, Ref: () => [], JSON, String, Array });
  vm.runInContext(script, context);
  const out = vm.runInContext('run()', context);
  return { out: JSON.parse(out), seen };
}

test('buildScript：URL / 用户 / 密码都在脚本字面量里，往返不变；危险字符不会破坏脚本', () => {
  const script = netfs.buildScript({ url: 'smb://nas/s/p', mountPath: '/Volumes', user: 'bridge-member', password: PW, sub: true, atDir: false });
  const { line, cfg } = cfgOf(script);
  assert.equal(cfg.password, PW);
  assert.equal(cfg.user, 'bridge-member');
  assert.equal(cfg.url, 'smb://nas/s/p');
  // 字面量那一行里没有裸的 U+2028 / U+2029，也没有能提前结束 script 标签的写法
  assert.ok(!line.includes(String.fromCharCode(0x2028)) && !line.includes(String.fromCharCode(0x2029)));
  assert.ok(!line.includes('</script>') && !line.includes('<'));
  // 脚本本身能被 JS 解析
  assert.doesNotThrow(() => new vm.Script(script));
});

test('buildScript：脚本在假 JXA 环境里按选项行为（只有 sub / atDir 时才带对应选项）', () => {
  const base = { url: 'smb://nas/s', mountPath: '/Volumes', user: 'u', password: 'pw' };
  const plain = runScript(netfs.buildScript({ ...base, sub: false, atDir: false }));
  assert.deepEqual(plain.out, { rc: 0, points: ['/Volumes/x'] });
  assert.equal(plain.seen.call.open.UIOption, 'NoUI');
  assert.equal(plain.seen.call.mnt.AllowSubMounts, undefined);
  assert.equal(plain.seen.call.mnt.MountAtMountDir, undefined);
  assert.equal(plain.seen.call.mnt.SoftMount, true);
  assert.equal(plain.seen.call.user, 'u');
  assert.equal(plain.seen.call.pass, 'pw');
  const sub = runScript(netfs.buildScript({ ...base, sub: true, atDir: false }));
  assert.equal(sub.seen.call.mnt.AllowSubMounts, true);
  assert.equal(sub.seen.call.mnt.MountAtMountDir, undefined);
  const dir = runScript(netfs.buildScript({ ...base, mountPath: '/Users/me/x', sub: false, atDir: true }));
  assert.equal(dir.seen.call.mnt.MountAtMountDir, true);
  assert.equal(dir.seen.call.mountPath, '/Users/me/x');
  // 密码里的危险字符原样到达 NetFS
  const tricky = runScript(netfs.buildScript({ ...base, password: PW }));
  assert.equal(tricky.seen.call.pass, PW);
});

test('buildScript：钥匙串方式（user / password 为 null）原样传 null', () => {
  const r = runScript(netfs.buildScript({ url: 'smb://nas/s', mountPath: '/Volumes', user: null, password: null, sub: false, atDir: false }));
  assert.equal(r.seen.call.user, null);
  assert.equal(r.seen.call.pass, null);
});

test('buildScript：导入 NetFS 失败时脚本自己回 err:import，挂载抛异常回 err:exception，都不把异常文字带出来', () => {
  const script = netfs.buildScript({ url: 'smb://nas/s', mountPath: '/Volumes', user: 'u', password: PW });
  assert.deepEqual(runScript(script, { throwOnImport: true }).out, { rc: null, err: 'import' });
  const r = runScript(script, { throwOnMount: true });
  assert.deepEqual(r.out, { rc: null, err: 'exception' });
});

test('urlOf：共享与子路径逐段编码，不带用户和密码', () => {
  assert.equal(netfs.urlOf({ host: 'nas', share: 'My Share', path: 'bridge-users/alice 7' }), 'smb://nas/My%20Share/bridge-users/alice%207');
  assert.equal(netfs.urlOf({ host: '192.0.2.6', share: 'Projects', path: '' }), 'smb://192.0.2.6/Projects');
  assert.equal(netfs.urlOf({ host: 'nas', share: '中文', path: '' }), 'smb://nas/' + encodeURIComponent('中文'));
});

const ITEM = { host: 'nas', share: 'Projects', path: 'bridge-users/alice-7k3m', mountPoint: '/Volumes/alice-7k3m', method: 'volumes' };

test('mount：osascript 的参数恰好是 -l JavaScript -，脚本走 stdin，密码不在参数里', async () => {
  const calls = [];
  const run = async (file, args, opts) => { calls.push({ file, args: [...args], input: opts.input, timeout: opts.timeout }); return { code: 0, stdout: '{"rc":0,"points":["/Volumes/alice-7k3m"]}\n' }; };
  const r = await netfs.mount(ITEM, { user: 'bridge-member', password: PW, domain: '' }, { run });
  assert.deepEqual(r, { rc: 0, points: ['/Volumes/alice-7k3m'] });
  assert.equal(calls[0].file, '/usr/bin/osascript');
  assert.deepEqual(calls[0].args, ['-l', 'JavaScript', '-']);
  assert.ok(calls[0].input.includes('smb://nas/Projects/bridge-users/alice-7k3m'));
  assert.ok(calls[0].timeout >= 30_000 && calls[0].timeout <= 60_000);
  assert.ok(!JSON.stringify(calls[0].args).includes('p<'));
  const { cfg } = cfgOf(calls[0].input);
  assert.equal(cfg.mountPath, '/Volumes');
  assert.equal(cfg.sub, true);
  assert.equal(cfg.atDir, false);
  assert.equal(cfg.user, 'bridge-member');
});

test('mount：dir 方式用挂载点本身当 mountpath；有域时用户写成 域;用户；整个共享不带 sub', async () => {
  const calls = [];
  const run = async (file, args, opts) => { calls.push(opts.input); return { code: 0, stdout: '{"rc":0,"points":[]}' }; };
  await netfs.mount({ host: 'nas', share: 'S', path: '', mountPoint: '/Users/me/x', method: 'dir' }, { user: 'u', password: 'pw', domain: 'WG' }, { run });
  const { cfg } = cfgOf(calls[0]);
  assert.equal(cfg.mountPath, '/Users/me/x');
  assert.equal(cfg.atDir, true);
  assert.equal(cfg.sub, false);
  assert.equal(cfg.user, 'WG;u');
});

test('mount：钥匙串方式（没有凭据）user / password 是 null', async () => {
  const calls = [];
  const run = async (file, args, opts) => { calls.push(opts.input); return { code: 0, stdout: '{"rc":0,"points":[]}' }; };
  await netfs.mount({ ...ITEM, path: '' }, null, { run });
  const { cfg } = cfgOf(calls[0]);
  assert.equal(cfg.user, null);
  assert.equal(cfg.password, null);
});

test('mount：失败路径——超时、osascript 非 0、输出解析不了、脚本自报错误', async () => {
  const mk = (res) => async () => res;
  assert.deepEqual(await netfs.mount(ITEM, null, { run: mk({ code: null, stdout: '', timedOut: true }) }), { rc: null, points: [], err: 'timeout' });
  assert.deepEqual(await netfs.mount(ITEM, null, { run: mk({ code: 1, stdout: '' }) }), { rc: null, points: [], err: 'osascript' });
  assert.deepEqual(await netfs.mount(ITEM, null, { run: mk({ code: 0, stdout: 'garbage' }) }), { rc: null, points: [], err: 'parse' });
  assert.deepEqual(await netfs.mount(ITEM, null, { run: mk({ code: 0, stdout: '{"rc":null,"err":"import"}' }) }), { rc: null, points: [], err: 'import' });
  assert.deepEqual(await netfs.mount(ITEM, null, { run: mk({ code: 0, stdout: '{"rc":80,"points":[]}' }) }), { rc: 80, points: [] });
  assert.deepEqual(await netfs.mount(ITEM, null, { run: async () => { throw new Error('x'); } }), { rc: null, points: [], err: 'osascript' });
});

test('mount：stdout / stderr 里出现密码也不会出现在返回值里（只取 rc 与挂载点）', async () => {
  const run = async () => ({ code: 0, stdout: JSON.stringify({ rc: 80, points: [], leak: PW }) });
  const r = await netfs.mount(ITEM, { user: 'u', password: PW, domain: '' }, { run });
  assert.ok(!JSON.stringify(r).includes('script'));
  assert.ok(!JSON.stringify(r).includes('中文'));
  const bad = async () => ({ code: 0, stdout: 'error near ' + PW });
  const r2 = await netfs.mount(ITEM, { user: 'u', password: PW, domain: '' }, { run: bad });
  assert.ok(!JSON.stringify(r2).includes('中文'));
});

test('mount：挂载点列表只收字符串，最多 4 个', async () => {
  const run = async () => ({ code: 0, stdout: JSON.stringify({ rc: 0, points: ['/Volumes/a', 5, null, '/Volumes/b', '/c', '/d', '/e'] }) });
  const r = await netfs.mount(ITEM, null, { run });
  assert.deepEqual(r.points, ['/Volumes/a', '/Volumes/b', '/c', '/d']);
});

test('rcToState：返回码映射', () => {
  assert.equal(netfs.rcToState(0), 'ok');
  assert.equal(netfs.rcToState(17), 'exists');
  for (const rc of [80, 13, -128]) assert.equal(netfs.rcToState(rc), 'auth-failed', String(rc));
  assert.equal(netfs.rcToState(2), 'path-missing');
  for (const rc of [60, 64, 65, 50, 51, 61]) assert.equal(netfs.rcToState(rc), 'host-unreachable', String(rc));
  assert.equal(netfs.rcToState(9999), 'mount-failed');
  assert.equal(netfs.rcToState(null, 'timeout'), 'host-unreachable');
  assert.equal(netfs.rcToState(null, 'import'), 'unsupported');
  assert.equal(netfs.rcToState(null, 'osascript'), 'unsupported');
  assert.equal(netfs.rcToState(null, 'exception'), 'mount-failed');
  assert.equal(netfs.rcToState(null, 'parse'), 'mount-failed');
});

test('rcToState：NetAuth 的负认证错误码（账号受限 / 需改密码 / 不符合密码策略）按认证失败处理，不进普通退避', () => {
  for (const rc of [-6003, -6004, -6005]) assert.equal(netfs.rcToState(rc), 'auth-failed', String(rc));
});

test('unmount：/sbin/umount 不加 -f；路径必须是绝对路径', async () => {
  const calls = [];
  const run = async (file, args) => { calls.push([file, ...args]); return { code: 0, stdout: '' }; };
  assert.equal(await netfs.unmount('/Volumes/alice-7k3m', { run }), true);
  assert.deepEqual(calls[0], ['/sbin/umount', '/Volumes/alice-7k3m']);
  assert.equal(await netfs.unmount('relative', { run }), false);
  assert.equal(await netfs.unmount('/', { run }), false);
  assert.equal(calls.length, 1);
  assert.equal(await netfs.unmount('/Volumes/x', { run: async () => ({ code: 1, stdout: '' }) }), false);
  assert.equal(await netfs.unmount('/Volumes/x', { run: async () => { throw new Error('x'); } }), false);
});

test('mountSmbfsFallback：只在整个共享时可用（usage 没有子路径），用 -N，参数里没有密码', async () => {
  const calls = [];
  const run = async (file, args) => { calls.push([file, ...args]); return { code: 0, stdout: '' }; };
  const ok = await netfs.mountSmbfsFallback({ host: 'nas', share: 'My Share', path: '', mountPoint: '/Users/me/x', method: 'dir' }, { run });
  assert.deepEqual(ok, { rc: 0 });
  assert.deepEqual(calls[0], ['/sbin/mount_smbfs', '-N', '//nas/My%20Share', '/Users/me/x']);
  assert.deepEqual(await netfs.mountSmbfsFallback({ host: 'nas', share: 'S', path: 'sub', mountPoint: '/Users/me/x', method: 'dir' }, { run }), { rc: null, err: 'unsupported' });
  assert.deepEqual(await netfs.mountSmbfsFallback({ host: 'nas', share: 'S', path: '', mountPoint: '/Volumes/S', method: 'volumes' }, { run }), { rc: null, err: 'unsupported' });
  assert.equal(calls.length, 1);
});
