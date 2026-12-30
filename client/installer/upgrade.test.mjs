// 安装器覆盖升级的端到端回归：用真的 bridge-client.iss 与 kill-stale.ps1 编出小安装包，真的装一遍。
// 只换掉 AppId（互斥名随它走）与落盘位置，不碰本机装着的 Bridge；每个情形各用一套，所以能同时跑。要 Windows + Inno Setup 6，缺了就跳过；make-installer.ps1 出包前会跑。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REAL_GUID = '7B3C1E42-9A6D-4F58-8C21-BD5E4A0F91C7';
const ISCC = process.env.BRIDGE_ISCC || [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, path.join(process.env.LOCALAPPDATA || '', 'Programs')]
  .filter(Boolean).map((d) => path.join(d, 'Inno Setup 6', 'ISCC.exe')).find((f) => fs.existsSync(f));
const skip = process.platform !== 'win32' ? '只在 Windows 上跑' : !ISCC && '没装 Inno Setup 6';

const iss = fs.readFileSync(path.join(HERE, 'bridge-client.iss'), 'utf8').replace(/\r\n/g, '\n');

test('会被删掉或覆盖的旧文件都在装前快照的范围内；version.json 最后写', () => {
  const code = iss.slice(iss.indexOf('\nfunction SnapshotOldFiles('), iss.indexOf('\nfunction RestoreDir('));
  const covered = [...code.matchAll(/Items\.Add\('([^']+)'\);/g)].map((m) => m[1]);
  assert.ok(covered.length > 10);
  const inScope = (rel) => covered.some((c) => rel === c || rel.startsWith(c + '\\')) || /^app\\ClaudeBridge-offline-/.test(rel);
  const section = (name, next) => iss.slice(iss.indexOf(`\n[${name}]\n`), iss.indexOf(`\n[${next}]\n`)).split('\n');
  const deleted = section('InstallDelete', 'Icons').flatMap((l) => /^Type:.*Name: "\{app\}\\([^"]+)"/.exec(l)?.[1] ?? []);
  assert.ok(deleted.length > 10);
  assert.deepEqual(deleted.filter((rel) => !inScope(rel)), [], '[InstallDelete] 里有快照没盖住的，安装失败时回不来');
  const files = section('Files', 'InstallDelete').filter((l) => /^Source:/.test(l) && /DestDir/.test(l));
  // {app}\\app 由 app-core / app-server 两份拼成，它们的内容由下面的端到端逐个文件核对
  const dests = files.map((l) => /DestDir: "\{app\}\\?([^"]*)"/.exec(l)[1]).filter((d) => d && d !== 'app');
  assert.deepEqual(dests.filter((d) => !inScope(d)), []);
  assert.match(files.at(-1), /version\.json/, 'version.json 是完成标记，要排在 [Files] 最后');
});

// 一个情形用的全部东西：自己的 AppId、目录、两版安装包
async function sandbox(run) {
  const TEST_GUID = randomUUID().toUpperCase();
  // 目录名带空格、中文与括号：用户名里常有
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge 升级 (测试) '));
  const app = path.join(root, 'app dir');
  const local = path.join(root, 'local');
  // 安装器解包用的临时目录：被杀的安装器不会自己清，放进沙箱一起收
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp);
  const read = (rel) => { try { return fs.readFileSync(path.join(app, rel), 'utf8'); } catch { return null; } };
  const put = (base, rel, text) => { const f = path.join(base, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };

  // 能跑一阵子的 exe 顶替桌面壳
  const PING = path.join(process.env.SystemRoot, 'System32', 'PING.EXE');
  const stage = (tag, extra = {}) => {
    const dir = path.join(root, 'stage-' + tag);
    const files = {
      'desktop/zz.dll': tag, 'desktop/resources/app.asar': tag, 'desktop/resources/app.asar.unpacked/n.node': tag, 'desktop/locales/zh-CN.pak': tag,
      'agent/server-run.mjs': tag, 'app-core/src/server.mjs': tag, [`app-core/src/only-${tag}.mjs`]: tag, 'app-core/node_modules/node-pty/pty.node': tag,
      'installer/bridge-client.ico': tag, 'version.json': tag, 'app-server/package.json': tag, 'app-server/public/index.html': tag,
      [`app-server/public/app/${tag}.js`]: tag, 'app-server/node_modules/dep/i.js': tag, 'runtime/node.exe': tag, ...extra,
    };
    for (const [rel, text] of Object.entries(files)) put(dir, rel, text);
    fs.copyFileSync(PING, path.join(dir, 'desktop', 'bridge-client.exe'));
    return dir;
  };
  const swap = (s, from, to) => { assert.ok(s.includes(from), '安装脚本里找不到 ' + from); return s.replaceAll(from, to); };
  const compile = (tag, inject = (s) => s) => {
    let s = swap(iss, REAL_GUID, TEST_GUID);
    for (const [k, d] of [['{localappdata}', local], ['{userprograms}', path.join(root, 'programs')], ['{userdesktop}', path.join(root, 'desktop')], ['{userstartup}', path.join(root, 'startup')]]) s = swap(s, k, d);
    s = swap(s, 'Compression=lzma2/max', 'Compression=none');
    s = swap(s, '4AE85FCE-A5CA-480A-B2F3-B39D2240F538', TEST_GUID);
    s = inject(s);
    const file = path.join(root, `${tag}.iss`);
    fs.writeFileSync(file, s);
    fs.copyFileSync(path.join(HERE, 'kill-stale.ps1'), path.join(root, 'kill-stale.ps1'));
    execFileSync(ISCC, ['/Q', `/DAppVersion=${tag}`, `/DStageDir=${path.join(root, 'stage-' + tag.split('-')[0])}`, '/DAppUserModelId=bridge.upgrade.test', `/O${root}`, file], { stdio: 'pipe' });
    return path.join(root, `bridge-client-setup-${tag}.exe`);
  };
  let setup = null;
  const install = (exe, more = []) => new Promise((resolve, reject) => {
    const p = setup = spawn(exe, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/CLOSEAPPLICATIONS', `/DIR=${app}`, `/LOG=${path.join(root, 'install.log')}`, ...more],
      { stdio: 'ignore', env: { ...process.env, TEMP: tmp, TMP: tmp } });
    p.once('error', reject); p.once('exit', (code) => { fs.rmSync(path.join(app, 'test.parked'), { force: true }); resolve(code); });
  });
  // 占住一个文件，等价于别的程序开着它。share：允许别人做什么（'ReadWrite' = 能写不能删，C 的 fopen 就是这样）
  const lock = async (rel, share = 'Read') => {
    const p = spawn('powershell.exe', ['-NoProfile', '-Command', '$h=[IO.File]::Open($env:LOCK_FILE,"Open","Read",$env:LOCK_SHARE); "locked"; [Console]::In.ReadLine()'],
      { env: { ...process.env, LOCK_FILE: path.join(app, rel), LOCK_SHARE: share }, stdio: ['pipe', 'pipe', 'ignore'] });
    await new Promise((resolve, reject) => { p.stdout.once('data', resolve); p.once('exit', () => reject(new Error('没锁上 ' + rel))); });
    return () => new Promise((resolve) => { p.once('exit', resolve); p.stdin.end('\n'); });
  };
  // 在安装脚本的某一处插一段；stopAt 让安装器走到那里就停住等着被杀（等价于断电）
  const STEP = 'procedure CurStepChanged(CurStep: TSetupStep);\nbegin\n';
  const atStep = (code) => (s) => swap(s, STEP, STEP + code);
  const PARK = "SaveStringToFile(ExpandConstant('{app}\\test.parked'), '', False); Sleep(60000);";
  const parked = path.join(app, 'test.parked');
  const waitParked = async () => { for (let i = 0; i < 400 && !fs.existsSync(parked); i++) await new Promise((r) => setTimeout(r, 100)); assert.ok(fs.existsSync(parked), '安装器没走到停住的地方'); };
  const killMidway = async (exe) => {
    const done = install(exe);
    await waitParked();
    spawnSync('taskkill', ['/PID', String(setup.pid), '/T', '/F'], { stdio: 'ignore' });
    await done;
  };
  // 每个随包文件都是 tag 这一版：失败后回到的必须是完整的旧版，不能新旧混装
  const assertVersion = (tag, other) => {
    for (const rel of ['version.json', 'desktop/zz.dll', 'desktop/resources/app.asar', 'desktop/resources/app.asar.unpacked/n.node', 'desktop/locales/zh-CN.pak', 'agent/server-run.mjs',
      'app/src/server.mjs', `app/src/only-${tag}.mjs`, 'app/package.json', 'app/public/index.html', `app/public/app/${tag}.js`, 'app/node_modules/dep/i.js', 'app/node_modules/node-pty/pty.node', 'runtime/node.exe']) {
      assert.equal(read(rel), tag, rel);
    }
    if (other) for (const rel of [`app/src/only-${other}.mjs`, `app/public/app/${other}.js`]) assert.equal(read(rel), null, rel + ' 应已清掉');
    assert.equal(fs.existsSync(path.join(app, '.previous')), false, '.previous 应已清掉');
  };

  try {
    stage('1'); stage('2');
    const v1 = compile('1');
    const v2 = compile('2');
    assert.equal(await install(v1), 0);
    await run({ root, app, local, PING, v1, v2, read, put, swap, compile, install, lock, atStep, STEP, PARK, parked, waitParked, killMidway, assertVersion,
      // 一开始拷贝就中止
      failing: () => compile('2-abort', atStep('  if CurStep = ssInstall then Abort;\n')),
      // 开始拷贝前停几秒再继续
      slow: () => compile('2-slow', atStep(`  if CurStep = ssInstall then begin ${PARK.replace('60000', '6000')} end;\n`)),
      // 旧源码刚被清掉就停住等着被杀
      early: () => compile('2-early', atStep(`  if CurStep = ssInstall then begin DelTree(ExpandConstant('{app}\\app\\src'), True, True, True); ${PARK} end;\n`)),
      // 只差 version.json 没写时停住等着被杀
      late: () => compile('2-late', (s) => swap(swap(s, 'Source: "{#StageDir}\\version.json"; DestDir: "{app}"; Flags: ignoreversion', 'Source: "{#StageDir}\\version.json"; DestDir: "{app}"; Flags: ignoreversion; BeforeInstall: TestPark'),
        STEP, `procedure TestPark();\nbegin\n  ${PARK}\nend;\n\n${STEP}`)),
      // 占用检查之后才被锁上：开始拷贝前由安装器自己开住一个靠后的文件，走到它时前面的都已经换成新版
      racy: () => compile('2-racy', (s) => atStep("  if CurStep = ssInstall then TestHold := TFileStream.Create(ExpandConstant('{app}\\runtime\\node.exe'), fmOpenRead or fmShareDenyWrite);\n  if CurStep = ssDone then TestHold.Free;\n")(s)
        .replace('procedure DeinitializeSetup();\nbegin\n', 'procedure DeinitializeSetup();\nbegin\n  TestHold.Free;\n').replace('\n[Code]\nvar\n', '\n[Code]\nvar\n  TestHold: TFileStream;\n')),
      // 被杀时没有回滚，新版多出来的文件会留着（不影响旧版），核对前先拿掉
      dropStrays: () => { for (const rel of ['app/src/only-2.mjs', 'app/public/app/2.js']) fs.rmSync(path.join(app, rel), { force: true }); },
    });
  } finally {
    const un = path.join(app, 'unins000.exe');
    if (fs.existsSync(un)) spawnSync(un, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'], { stdio: 'ignore', env: { ...process.env, TEMP: tmp, TMP: tmp } });
    spawnSync('reg', ['delete', `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{${TEST_GUID}}_is1`, '/f'], { stdio: 'ignore' });
    if (process.env.KEEP_UPGRADE_TEST) console.log(root);
    else fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
}

const scenarios = {
  '正常升级：旧文件换干净，用户数据不动': async ({ v1, v2, install, put, app, read, assertVersion }) => {
    assertVersion('1');
    put(app, 'app/uploads/mine.txt', 'mine');
    put(app, 'desktop/resources/app/main.cjs', '散文件时代的旧壳');
    put(app, 'app/node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe', '旧版内嵌');
    assert.equal(await install(v2), 0);
    assertVersion('2', '1');
    assert.equal(read('app/uploads/mine.txt'), 'mine');
    assert.equal(read('desktop/resources/app/main.cjs'), null);
    assert.equal(read('app/node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe'), null);
    assert.equal(await install(v1), 0);
    assertVersion('1', '2');
  },
  '文件一直被占用（desktop/zz.dll）：拒绝安装，什么都不动；放开后照常能装': busyRefused('desktop/zz.dll', 'Read'),
  '文件一直被占用（app/src/server.mjs）：拒绝安装，什么都不动；放开后照常能装': busyRefused('app/src/server.mjs', 'ReadWrite'),
  '文件一直被占用（app/package.json）：拒绝安装，什么都不动；放开后照常能装': busyRefused('app/package.json', 'ReadWrite'),
  '装到一半失败：回到完整的旧版，用户数据不动': async ({ install, racy, put, app, read, assertVersion }) => {
    put(app, 'app/uploads/mine.txt', 'mine');
    put(app, 'desktop/resources/app/main.cjs', '散文件时代的旧壳');
    assert.equal(await install(racy()), 5);
    assertVersion('1', '2');
    assert.equal(read('desktop/resources/app/main.cjs'), '散文件时代的旧壳');
    assert.equal(read('app/uploads/mine.txt'), 'mine');
  },
  '断电在刚开始拷贝时：下次安装装不成，也先回到完整的旧版': interrupted('early'),
  '断电在只差最后一个文件时：下次安装装不成，也先回到完整的旧版': interrupted('late'),
  '断电之后，下次安装又因占用被拒：旧版照样先回来，放开后能装': async ({ v2, install, early, killMidway, lock, read, assertVersion }) => {
    await killMidway(early());
    const release = await lock('agent/server-run.mjs');
    try { assert.equal(await install(v2), 7); } finally { await release(); }
    assert.equal(read('app/src/server.mjs'), '1');
    assert.equal(await install(v2), 0);
    assertVersion('2', '1');
  },
  '安装开始后才被占用、一直不放：反复重试也不会越装越坏': async ({ v2, install, slow, failing, waitParked, lock, read, assertVersion }) => {
    const done = install(slow());
    await waitParked();
    const release = await lock('app/package.json', 'ReadWrite');
    try {
      assert.equal(await done, 5);
      assert.equal(read('version.json'), '1');
      assert.equal(await install(v2), 7);
    } finally { await release(); }
    assert.notEqual(await install(failing()), 0);
    assertVersion('1', '2');
  },
  '还原不完就不许接着装，哪怕查不了占用（PowerShell 被禁）': async ({ install, late, failing, compile, swap, killMidway, lock, dropStrays, assertVersion }) => {
    const blind = compile('2-blind', (s) => swap(s, 'if ResultCode = 3 then', 'if ResultCode = 333 then'));
    await killMidway(late());
    const release = await lock('agent/server-run.mjs', 'ReadWrite');
    try { for (let i = 0; i < 2; i++) assert.equal(await install(blind), 7); } finally { await release(); }
    assert.notEqual(await install(failing()), 0);
    dropStrays();
    assertVersion('1', '2');
  },
  '两个安装器同时跑：后来的退出，先来的照常装完': async ({ v2, install, slow, waitParked, assertVersion }) => {
    const done = install(slow());
    await waitParked();
    assert.equal(await install(v2), 1);
    assert.equal(await done, 0);
    assertVersion('2', '1');
  },
  '只读文件、丢了版本文件的旧安装：照样能装，装不成也回得去': async ({ v2, install, racy, put, app, read, assertVersion }) => {
    fs.chmodSync(path.join(app, 'app/src/server.mjs'), 0o444);
    fs.chmodSync(path.join(app, 'agent/server-run.mjs'), 0o444);
    fs.rmSync(path.join(app, 'version.json'));
    assert.equal(await install(racy()), 5);
    assert.equal(read('version.json'), '{}');
    put(app, 'version.json', '1');
    assertVersion('1', '2');
    assert.equal(await install(v2), 0);
    assertVersion('2', '1');
  },
  '文件都装完、收尾前断电：算装成了，之后失败不会退回更旧的版本': async ({ install, compile, atStep, PARK, killMidway, failing, put, app, read, assertVersion }) => {
    await killMidway(compile('2-done', atStep(`  if CurStep = ssPostInstall then begin ${PARK} end;\n`)));
    assert.equal(read('version.json'), '2');
    const bad = failing();
    assert.notEqual(await install(bad), 0);
    assertVersion('2', '1');
    // 快照删到一半的残留（只剩空目录、个别文件）同样不能拿来当旧版
    put(app, '.previous/app/src/server.mjs', '更旧的');
    fs.mkdirSync(path.join(app, '.previous/app/public'), { recursive: true });
    assert.notEqual(await install(bad), 0);
    assertVersion('2', '1');
  },
  '安装目录被别的程序看着（终端停在里面、编辑器在监视）：照常能装': async ({ v2, install, app, PING, assertVersion }) => {
    const sitting = spawn(PING, ['-n', '120', '127.0.0.1'], { cwd: path.join(app, 'app', 'src'), stdio: 'ignore' });
    const watcher = fs.watch(path.join(app, 'app', 'public', 'app'), () => {});
    watcher.on('error', () => {});
    try { assert.equal(await install(v2), 0); } finally { sitting.kill(); watcher.close(); }
    assertVersion('2', '1');
  },
  '安装期间又点了一次图标：拉起的旧壳被收掉，安装照常完成；装完打开的不受影响': async ({ install, slow, waitParked, app, assertVersion }) => {
    const done = install(slow());
    await waitParked();
    const shell = spawn(path.join(app, 'desktop', 'bridge-client.exe'), ['-n', '60', '127.0.0.1'], { stdio: 'ignore' });
    const gone = new Promise((resolve) => shell.once('exit', resolve));
    assert.equal(await done, 0);
    await gone;
    assertVersion('2', '1');
    const fresh = spawn(path.join(app, 'desktop', 'bridge-client.exe'), ['-n', '4', '127.0.0.1'], { stdio: 'ignore' });
    assert.equal(await new Promise((resolve) => fresh.once('exit', resolve)), 0, '装完打开的壳被误杀');
  },
  '改成只装桌面客户端：服务端那部分收掉，源码与 node-pty 留着': async ({ v2, install, read }) => {
    assert.equal(await install(v2, ['/COMPONENTS=client']), 0);
    for (const rel of ['app/src/server.mjs', 'app/node_modules/node-pty/pty.node']) assert.equal(read(rel), '2', rel);
    for (const rel of ['runtime/node.exe', 'app/package.json', 'app/public/index.html', 'app/node_modules/dep/i.js']) assert.equal(read(rel), null, rel);
  },
};

function busyRefused(rel, share) {
  return async ({ v2, install, lock, local, assertVersion }) => {
    const release = await lock(rel, share);
    try { assert.equal(await install(v2), 7); } finally { await release(); }
    assertVersion('1', '2');
    const log = fs.readFileSync(path.join(local, 'bridge-client', 'updates', 'kill-stale.log'), 'utf8');
    assert.ok(log.split('\n').some((l) => l.includes('LOCKED') && l.includes(rel.replaceAll('/', '\\'))), log);
    assert.equal(await install(v2), 0);
    assertVersion('2', '1');
  };
}

function interrupted(where) {
  return async ({ install, failing, killMidway, dropStrays, read, assertVersion, ...packs }) => {
    await killMidway(packs[where]());
    assert.equal(read('version.json'), null, '没装完就不该有完成标记');
    assert.notEqual(await install(failing()), 0);
    dropStrays();
    assertVersion('1', '2');
  };
}

// 大半时间在等（占用重试、停住的安装器），多个同时跑不吃 CPU；要等占用重试的最久，先开
test('覆盖升级', { skip, timeout: 300_000, concurrency: 8 }, async (t) => {
  const order = Object.entries(scenarios).sort(([a], [b]) => /占用/.test(b) - /占用/.test(a));
  await Promise.all(order.map(([name, run]) => t.test(name, () => sandbox(run))));
});
