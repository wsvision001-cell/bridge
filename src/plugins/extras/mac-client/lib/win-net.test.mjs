import test from 'node:test';
import assert from 'node:assert/strict';
import { parseNetUse, parseRegShares, makeWinNet } from './win-net.mjs';

const NET_EN = [
  'New connections will be remembered.',
  '',
  '',
  'Status       Local     Remote                    Network',
  '',
  '-------------------------------------------------------------------------------',
  'OK           Z:        \\\\nas\\share                 Microsoft Windows Network',
  'Disconnected Y:        \\\\nas\\my share              Microsoft Windows Network',
  'Unavailable  X:        \\\\mac\\bridge-ws',
  '             W:        \\\\srv\\data               Microsoft Windows Network',
  '                       \\\\nas\\wrapped-without-drive',
  'The command completed successfully.',
  '',
].join('\r\n');

const NET_ZH = [
  '会记住新的连接。',
  '',
  '状态       本地      远程                      网络',
  '',
  '-------------------------------------------------------------------------------',
  'OK           Z:        \\\\nas\\共享                  Microsoft Windows Network',
  '已断开连接   Y:        \\\\nas\\other                 Microsoft Windows Network',
  '命令成功完成。',
].join('\r\n');

test('parseNetUse：中英文输出都能取出盘符和 UNC', () => {
  assert.deepEqual(parseNetUse(NET_EN), [
    { drive: 'Z:', unc: '\\\\nas\\share' },
    { drive: 'Y:', unc: '\\\\nas\\my share' },
    { drive: 'X:', unc: '\\\\mac\\bridge-ws' },
    { drive: 'W:', unc: '\\\\srv\\data' },
  ]);
  assert.deepEqual(parseNetUse(NET_ZH), [
    { drive: 'Z:', unc: '\\\\nas\\共享' },
    { drive: 'Y:', unc: '\\\\nas\\other' },
  ]);
});

test('parseNetUse：没有条目、空输入都回空', () => {
  assert.deepEqual(parseNetUse('New connections will be remembered.\r\n\r\nThere are no entries in the list.\r\n'), []);
  assert.deepEqual(parseNetUse(''), []);
  assert.deepEqual(parseNetUse(undefined), []);
});

const REG = [
  '',
  'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Services\\LanmanServer\\Shares',
  ['    Users    REG_MULTI_SZ    CATimeout=0', 'CSCFlags=2048', 'MaxUses=4294967295',
    'Path=C:\\Users', 'Permissions=860', 'Remark=', 'ShareName=Users', 'Type=0'].join('\\0'),
  '    项目 共享    REG_MULTI_SZ    CATimeout=0\\0Path=D:\\带 空格\\项目\\0ShareName=项目 共享\\0Type=0',
  '    NoPath    REG_MULTI_SZ    CATimeout=0\\0ShareName=NoPath\\0Type=0',
  '    坏行没有类型 CATimeout=0',
  '    Digits    REG_MULTI_SZ    Path=E:\\0data\\0ShareName=Digits\\0Type=0',
  '',
  'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Services\\LanmanServer\\Shares\\Security',
  '',
].join('\r\n');

test('parseRegShares：取 Path 和 ShareName，路径带空格、中文、反斜杠加数字都行，坏行跳过', () => {
  assert.deepEqual(parseRegShares(REG), [
    { name: 'Users', path: 'C:\\Users' },
    { name: '项目 共享', path: 'D:\\带 空格\\项目' },
    { name: 'Digits', path: 'E:\\0data' },
  ]);
  assert.deepEqual(parseRegShares(''), []);
});

test('makeWinNet：缓存 60 秒、非 Windows 不跑命令、命令失败回空', async () => {
  let calls = 0;
  let t = 1000;
  const execFile = (file, args, opts, cb) => { calls++; cb(null, Buffer.from(NET_EN)); };
  const net = makeWinNet({ execFile, platform: 'win32', now: () => t, systemRoot: 'C:\\Windows' });
  assert.equal((await net.runNetUse()).length, 4);
  assert.equal((await net.runNetUse()).length, 4);
  assert.equal(calls, 1);
  t += 61_000;
  await net.runNetUse();
  assert.equal(calls, 2);

  const mac = makeWinNet({ execFile, platform: 'darwin' });
  assert.deepEqual(await mac.runNetUse(), []);
  assert.deepEqual(await mac.runRegShares(), []);
  assert.equal(calls, 2);

  const bad = makeWinNet({ execFile: (f, a, o, cb) => cb(new Error('boom')), platform: 'win32' });
  assert.deepEqual(await bad.runRegShares(), []);
});

test('makeWinNet：只跑写死的命令；输出是 GBK 时也能解出中文', async () => {
  const seen = [];
  // 「共享」的 GBK 字节：B9 B2 CF ED
  const bytes = Buffer.concat([Buffer.from('OK  Z:  \\\\nas\\'), Buffer.from([0xb9, 0xb2, 0xcf, 0xed]), Buffer.from('   Microsoft Windows Network')]);
  const net = makeWinNet({ execFile: (file, args, opts, cb) => { seen.push([file, args]); cb(null, bytes); }, platform: 'win32', systemRoot: 'C:\\Windows' });
  assert.deepEqual(await net.runNetUse(), [{ drive: 'Z:', unc: '\\\\nas\\共享' }]);
  await net.runRegShares();
  assert.match(seen[0][0], /net\.exe$/i);
  assert.deepEqual(seen[0][1], ['use']);
  assert.match(seen[1][0], /reg\.exe$/i);
  assert.deepEqual(seen[1][1], ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\LanmanServer\\Shares']);
});
