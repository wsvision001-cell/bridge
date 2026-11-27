'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const kc = require('./mac-keychain.cjs');

const SECRET = 'p a"s\\s\'$中文`x';
const ATTRS = [
  'keychain: "/Users/me/Library/Keychains/login.keychain-db"',
  'version: 512',
  'class: "inet"',
  'attributes:',
  '    0x00000007 <blob>="Bridge member NAS"',
  '    "acct"<blob>="bridge-member"',
  '    "icmt"<blob>="bridge-mac-client rev=Hk2m9QxTzv0aB1cD"',
  '    "ptcl"<uint32>="smb "',
  '    "srvr"<blob>="nas"',
  '',
].join('\n');

// 假的 security：按子命令分派，记下每次调用的 args 与 input
function makeRun(handlers = {}) {
  const calls = [];
  const store = { password: null };
  const run = async (file, args, opts = {}) => {
    calls.push({ file, args: [...args], input: opts.input, timeout: opts.timeout });
    const sub = args[0] === '-i' ? 'interactive' : args[0];
    if (handlers[sub]) return handlers[sub]({ args, input: opts.input, store });
    return { code: 1, stdout: '' };
  };
  return { run, calls, store };
}

test('quoteForSecurityI：空格、引号、反斜杠、单引号、$、中文、反引号都包进双引号并转义', () => {
  assert.equal(kc.quoteForSecurityI('a b'), '"a b"');
  assert.equal(kc.quoteForSecurityI('say "hi"'), '"say \\"hi\\""');
  assert.equal(kc.quoteForSecurityI('a\\b'), '"a\\\\b"');
  assert.equal(kc.quoteForSecurityI("it's $HOME 中文`x`"), '"it\'s $HOME 中文`x`"');
  assert.equal(kc.quoteForSecurityI(''), '""');
});

test('quoteForSecurityI：换行、回车、空字符一律拒绝（会截断命令行或注入第二条命令）', () => {
  for (const bad of ['a\nb', 'a\rb', 'a\0b']) assert.throws(() => kc.quoteForSecurityI(bad), (e) => e.code === 'keychain-error');
  assert.throws(() => kc.quoteForSecurityI(123), (e) => e.code === 'keychain-error');
});

test('write：进程参数恰好是 [-i]，密码只在 input 里，命令带 label / 备注 / smb 协议', async () => {
  const { run, calls } = makeRun({
    interactive: ({ store, input }) => { store.password = SECRET; store.input = input; return { code: 0, stdout: '' }; },
    'find-internet-password': ({ store }) => ({ code: 0, stdout: store.password + '\n' }),
  });
  const k = kc.createKeychain({ run });
  await k.write({ host: 'nas', user: 'bridge-member', password: SECRET, rev: 'Hk2m9QxTzv0aB1cD' });
  const w = calls[0];
  assert.equal(w.file, '/usr/bin/security');
  assert.deepEqual(w.args, ['-i']);
  assert.match(w.input, /^add-internet-password -U /);
  assert.ok(w.input.includes('-s "nas"') && w.input.includes('-a "bridge-member"') && w.input.includes('-r "smb "'));
  assert.ok(w.input.includes('-l "Bridge member NAS"') && w.input.includes('-j "bridge-mac-client rev=Hk2m9QxTzv0aB1cD"'));
  assert.ok(w.input.includes('-T /usr/bin/security'));
  assert.ok(w.input.includes(kc.quoteForSecurityI(SECRET)));
  assert.ok(w.input.endsWith('\n'));
  assert.equal(w.input.trim().split('\n').length, 1);
  // 任何一次调用的 args 里都没有密码
  for (const c of calls) assert.ok(!JSON.stringify(c.args).includes('p a'), JSON.stringify(c.args));
  assert.ok(w.timeout > 0 && w.timeout <= 10_000);
});

test('write：有域时账号写成 域;用户', async () => {
  const { run, calls } = makeRun({
    interactive: ({ store }) => { store.password = 'pw'; return { code: 0, stdout: '' }; },
    'find-internet-password': () => ({ code: 0, stdout: 'pw\n' }),
  });
  await kc.createKeychain({ run }).write({ host: 'nas', user: 'u', domain: 'WORKGROUP', password: 'pw', rev: 'r' });
  assert.ok(calls[0].input.includes('-a "WORKGROUP;u"'));
  assert.deepEqual(calls[1].args.slice(0, 5), ['find-internet-password', '-s', 'nas', '-a', 'WORKGROUP;u']);
});

test('write：读回来不一致就删掉条目并报 keychain-error，错误文字里没有密码', async () => {
  const { run, calls } = makeRun({
    interactive: () => ({ code: 0, stdout: '' }),
    'find-internet-password': () => ({ code: 0, stdout: 'something else\n' }),
    'delete-internet-password': () => ({ code: 44, stdout: '' }),
  });
  await assert.rejects(
    () => kc.createKeychain({ run }).write({ host: 'nas', user: 'u', password: SECRET, rev: 'r' }),
    (e) => e.code === 'keychain-error' && !String(e.message).includes('p a') && !JSON.stringify(e).includes('p a'),
  );
  assert.ok(calls.some((c) => c.args[0] === 'delete-internet-password'));
});

test('write：security 超时或交互被拒绝都报 keychain-locked，别的失败报 keychain-error', async () => {
  for (const [res, code] of [
    [{ code: null, stdout: '', timedOut: true }, 'keychain-locked'],
    [{ code: 36, stdout: '' }, 'keychain-locked'],
    [{ code: 128, stdout: '' }, 'keychain-locked'],
    [{ code: 1, stdout: '' }, 'keychain-error'],
    [{ code: null, stdout: '', spawnFailed: true }, 'keychain-error'],
  ]) {
    const { run } = makeRun({ interactive: () => res });
    await assert.rejects(() => kc.createKeychain({ run }).write({ host: 'nas', user: 'u', password: 'pw', rev: 'r' }), (e) => e.code === code, JSON.stringify(res));
  }
});

test('write：host / user 里有换行时在拿到 run 之前就拒绝', async () => {
  const { run, calls } = makeRun();
  await assert.rejects(() => kc.createKeychain({ run }).write({ host: 'nas\nx', user: 'u', password: 'pw', rev: 'r' }), (e) => e.code === 'keychain-error');
  assert.equal(calls.length, 0);
});

test('hasItem：从属性输出里取 rev 和账号（不读密码），找不到回 null', async () => {
  const { run, calls } = makeRun({ 'find-internet-password': () => ({ code: 0, stdout: ATTRS }) });
  const k = kc.createKeychain({ run });
  assert.deepEqual(await k.hasItem({ host: 'nas' }), { rev: 'Hk2m9QxTzv0aB1cD', account: 'bridge-member' });
  assert.ok(!calls[0].args.includes('-w'));
  assert.ok(calls[0].args.includes('-l') && calls[0].args.includes('Bridge member NAS'));
  const none = kc.createKeychain({ run: makeRun({ 'find-internet-password': () => ({ code: 44, stdout: '' }) }).run });
  assert.equal(await none.hasItem({ host: 'nas' }), null);
  const locked = kc.createKeychain({ run: makeRun({ 'find-internet-password': () => ({ code: null, stdout: '', timedOut: true }) }).run });
  await assert.rejects(() => locked.hasItem({ host: 'nas' }), (e) => e.code === 'keychain-locked');
});

test('hasItem：给了 user 就按账号找；备注不是我们写的格式时 rev 为空串', async () => {
  const { run, calls } = makeRun({ 'find-internet-password': () => ({ code: 0, stdout: ATTRS.replace('bridge-mac-client rev=Hk2m9QxTzv0aB1cD', 'x') }) });
  const r = await kc.createKeychain({ run }).hasItem({ host: 'nas', user: 'bridge-member' });
  assert.equal(r.rev, '');
  assert.ok(calls[0].args.includes('-a') && calls[0].args.includes('bridge-member'));
});

test('read：密码从 stdout 出来（只去掉末尾换行），参数里没有密码', async () => {
  const { run, calls } = makeRun({ 'find-internet-password': () => ({ code: 0, stdout: ' pw with space \n' }) });
  const pw = await kc.createKeychain({ run }).read({ host: 'nas', user: 'u' });
  assert.equal(pw, ' pw with space ');
  assert.ok(calls[0].args.includes('-w'));
  assert.ok(!JSON.stringify(calls[0].args).includes('pw with'));
  const miss = kc.createKeychain({ run: makeRun({ 'find-internet-password': () => ({ code: 44, stdout: '' }) }).run });
  assert.equal(await miss.read({ host: 'nas', user: 'u' }), null);
});

test('removeAll：一直删到「找不到」，最多 5 次', async () => {
  let n = 0;
  const { run, calls } = makeRun({ 'delete-internet-password': () => ({ code: ++n <= 2 ? 0 : 44, stdout: '' }) });
  assert.equal(await kc.createKeychain({ run }).removeAll(), 2);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].args, ['delete-internet-password', '-r', 'smb ', '-l', 'Bridge member NAS']);
  const always = makeRun({ 'delete-internet-password': () => ({ code: 0, stdout: '' }) });
  assert.equal(await kc.createKeychain({ run: always.run }).removeAll(), 5);
  assert.equal(always.calls.length, 5);
});

test('removeAll：钥匙串被锁时抛 keychain-locked', async () => {
  const { run } = makeRun({ 'delete-internet-password': () => ({ code: null, stdout: '', timedOut: true }) });
  await assert.rejects(() => kc.createKeychain({ run }).removeAll(), (e) => e.code === 'keychain-locked');
});

test('run 自己抛错也归类成 keychain-error，不把原始错误文字带出去', async () => {
  const run = async () => { throw new Error('boom ' + SECRET); };
  await assert.rejects(
    () => kc.createKeychain({ run }).write({ host: 'nas', user: 'u', password: SECRET, rev: 'r' }),
    (e) => e.code === 'keychain-error' && !String(e.message).includes('boom') && !String(e.message).includes('p a'),
  );
});

test('hasItem：账号含非 ASCII 字符时 security 输出十六进制 blob，要解成 UTF-8（否则读不到条目、反复重拉凭据）', async () => {
  const out = ATTRS.replace('"acct"<blob>="bridge-member"', '"acct"<blob>=0xE4B8ADE69687E8B4A6E58FB7  "\\344\\270\\255\\346\\226\\207\\350\\264\\246\\345\\217\\267"');
  const { run } = makeRun({ 'find-internet-password': () => ({ code: 0, stdout: out }) });
  const r = await kc.createKeychain({ run }).hasItem({ host: 'nas' });
  assert.equal(r.account, '中文账号');
  assert.equal(r.rev, 'Hk2m9QxTzv0aB1cD');
});

test('hasItem：引号串里的 \\" 与 \\\\ 要反转义；<NULL> 的账号回退到调用方给的账号', async () => {
  const esc = ATTRS.replace('"acct"<blob>="bridge-member"', '"acct"<blob>="a\\"b\\\\c"');
  const r1 = await kc.createKeychain({ run: makeRun({ 'find-internet-password': () => ({ code: 0, stdout: esc }) }).run }).hasItem({ host: 'nas' });
  assert.equal(r1.account, 'a"b\\c');
  const nul = ATTRS.replace('"acct"<blob>="bridge-member"', '"acct"<blob>=<NULL>');
  const r2 = await kc.createKeychain({ run: makeRun({ 'find-internet-password': () => ({ code: 0, stdout: nul }) }).run }).hasItem({ host: 'nas', user: 'u', domain: 'D' });
  assert.equal(r2.account, 'D;u');
});

test('findSmbHost：只传 -s <host> -r "smb "（不带 -g/-w/-l），返回存在性与 acct，并区分成员统一凭据条目', async () => {
  const userAttrs = [
    'class: "inet"',
    'attributes:',
    '    0x00000007 <blob>="nas1"',
    '    "acct"<blob>="admin-user"',
    '    "ptcl"<uint32>="smb "',
    '    "srvr"<blob>="nas1"',
    '',
  ].join('\n');
  const { run, calls } = makeRun({
    'find-internet-password': ({ args }) => {
      const host = args[args.indexOf('-s') + 1];
      if (host === 'nas1') return { code: 0, stdout: userAttrs };
      if (host === '192.0.2.6') return { code: 0, stdout: ATTRS };
      return { code: 44, stdout: '' };
    },
  });
  const k = kc.createKeychain({ run });
  const r1 = await k.findSmbHost('nas1');
  assert.deepEqual(r1, { host: 'nas1', account: 'admin-user', isMember: false });
  assert.deepEqual(calls[0].args, ['find-internet-password', '-s', 'nas1', '-r', 'smb ']);
  assert.ok(!calls[0].args.includes('-w') && !calls[0].args.includes('-g') && !calls[0].args.includes('-l'));

  const r2 = await k.findSmbHost('192.0.2.6');
  assert.deepEqual(r2, { host: '192.0.2.6', account: 'bridge-member', isMember: true });

  assert.equal(await k.findSmbHost('NAS1'), null);

  const m = await kc.createKeychain({ run: makeRun({ 'find-internet-password': () => ({ code: 0, stdout: ATTRS }) }).run }).findMemberItem();
  assert.deepEqual(m, { account: 'bridge-member', host: 'nas', rev: 'Hk2m9QxTzv0aB1cD' });

  const withMdat = [
    'class: "inet"',
    'attributes:',
    '    0x00000007 <blob>="nas1"',
    '    "acct"<blob>="admin-user"',
    '    "mdat"<timedate>=0x32303236313132363132303030305A00  "20261126120000Z\\000"',
    '    "ptcl"<uint32>="smb "',
    '    "srvr"<blob>="nas1"',
    '',
  ].join('\n');
  const r3 = await kc.createKeychain({ run: makeRun({ 'find-internet-password': () => ({ code: 0, stdout: withMdat }) }).run }).findSmbHost('nas1');
  assert.deepEqual(r3, { host: 'nas1', account: 'admin-user', isMember: false, mdat: '20261126120000Z' });
});
