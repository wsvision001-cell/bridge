'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

const i18n = require('../i18n.cjs');
const macApp = require('./mac-app.cjs');
const macSelfUpdate = require('./mac-self-update.cjs');

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function makeTempDir(prefix = 'bridge-self-upd-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fakeResponse(body, { status = 200, ok = status >= 200 && status < 300 } = {}) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return {
    ok,
    status,
    async json() { return JSON.parse(bytes.toString('utf8')); },
    body: new ReadableStream({
      start(c) {
        c.enqueue(bytes);
        c.close();
      },
    }),
  };
}

function makeFakeBundle(dir, { version = '2026.12.01.0900' } = {}) {
  const appPath = path.join(dir, 'Bridge.app');
  fs.mkdirSync(path.join(appPath, 'Contents', 'Resources'), { recursive: true });
  fs.mkdirSync(path.join(appPath, 'Contents', 'MacOS'), { recursive: true });
  fs.writeFileSync(path.join(appPath, 'Contents', 'Info.plist'), '<plist/>', 'utf8');
  fs.writeFileSync(path.join(appPath, 'Contents', 'Resources', 'version.json'), JSON.stringify({ version }), 'utf8');
  return appPath;
}

const VALID_DR = 'designated => identifier "io.github.claude-bridge" and certificate leaf[subject.CN] = "Bridge Local Signing"';

// ── 1. 更新源配置 ──

test('readUpdateSource：读取默认仓库配置，空值/坏配置/非法名关闭 GitHub 来源', () => {
  assert.equal(macSelfUpdate.readUpdateSource(), 'wsvision001-cell/bridge');
  const dir = makeTempDir();
  try {
    const emptyCfg = path.join(dir, 'empty.json');
    fs.writeFileSync(emptyCfg, JSON.stringify({ githubRepo: '' }));
    assert.equal(macSelfUpdate.readUpdateSource(emptyCfg), '');

    const badJson = path.join(dir, 'bad.json');
    fs.writeFileSync(badJson, '{not json');
    assert.equal(macSelfUpdate.readUpdateSource(badJson), '');

    const badRepo = path.join(dir, 'bad-repo.json');
    fs.writeFileSync(badRepo, JSON.stringify({ githubRepo: 'https://github.com/a/b' }));
    assert.equal(macSelfUpdate.readUpdateSource(badRepo), '');

    assert.equal(macSelfUpdate.readUpdateSource(path.join(dir, 'missing.json')), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 2. GitHub Releases 解析 ──

test('parseGithubReleases：跳过 draft、保留 prerelease、按架构与最高版本筛选、解析 digest', () => {
  const h1 = 'a'.repeat(64);
  const h2 = 'B'.repeat(64);
  const releases = [
    {
      draft: true,
      prerelease: false,
      assets: [{
        name: 'Bridge-mac-arm64-2026.12.99.0000.zip',
        browser_download_url: 'https://example.invalid/draft.zip',
        digest: 'sha256:' + h1,
      }],
    },
    {
      draft: false,
      prerelease: false,
      body: '稳定版说明',
      assets: [
        {
          name: 'Bridge-mac-x64-2026.12.20.0000.zip',
          browser_download_url: 'https://example.invalid/x64.zip',
          digest: 'sha256:' + h1,
        },
        {
          name: 'Bridge-mac-arm64-2026.12.01.1000.zip',
          browser_download_url: 'https://example.invalid/old.zip',
          digest: 'sha256:' + h1,
          size: 12345,
        },
        {
          name: 'Bridge-mac-arm64-2026.12.05.1000.dmg',
          browser_download_url: 'https://example.invalid/dmg.dmg',
          digest: 'sha256:' + h1,
        },
      ],
    },
    {
      draft: false,
      prerelease: true,
      body: '预发布说明',
      assets: [
        {
          name: 'Bridge-mac-arm64-2026.12.10.0830.zip',
          browser_download_url: 'https://example.invalid/pre.zip',
          digest: 'sha256:' + h2,
          size: 54321,
        },
      ],
    },
  ];

  const picked = macSelfUpdate.parseGithubReleases(releases, { arch: 'arm64' });
  assert.ok(picked);
  assert.equal(picked.version, '2026.12.10.0830');
  assert.equal(picked.source, 'github');
  assert.equal(picked.prerelease, true);
  assert.equal(picked.sha256, 'b'.repeat(64));
  assert.equal(picked.fileName, 'Bridge-mac-arm64-2026.12.10.0830.zip');
  assert.equal(picked.downloadUrl, 'https://example.invalid/pre.zip');
  assert.equal(picked.size, 54321);
});

test('parseGithubReleases：缺 digest 或格式非法时 sha256 为空；非 https 或带凭据的链接被忽略', () => {
  const releases = [
    {
      draft: false,
      prerelease: false,
      assets: [
        { name: 'Bridge-mac-arm64-2026.12.02.0000.zip', browser_download_url: 'http://example.invalid/plain.zip', digest: 'sha256:' + 'a'.repeat(64) },
        { name: 'Bridge-mac-arm64-2026.12.03.0000.zip', browser_download_url: 'https://user:pass@example.invalid/cred.zip', digest: 'sha256:' + 'a'.repeat(64) },
        { name: 'Bridge-mac-arm64-2026.12.01.0000.zip', browser_download_url: 'https://example.invalid/nodigest.zip', digest: 'md5:1234' },
      ],
    },
  ];
  const picked = macSelfUpdate.parseGithubReleases(releases, { arch: 'arm64' });
  assert.ok(picked);
  assert.equal(picked.version, '2026.12.01.0000');
  assert.equal(picked.sha256, undefined);
});

// ── 3. GitHub 优先 + 服务端兜底规则 ──

test('lookupGithub：发送 Accept 头且不带认证令牌', async () => {
  const seen = [];
  const res = await macSelfUpdate.lookupGithub({
    repo: 'owner-demo/bridge-demo',
    arch: 'arm64',
    current: '2026.11.01.0000',
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers });
      return fakeResponse([
        {
          draft: false,
          prerelease: false,
          assets: [{
            name: 'Bridge-mac-arm64-2026.12.01.0000.zip',
            browser_download_url: 'https://example.invalid/Bridge-mac-arm64-2026.12.01.0000.zip',
            digest: 'sha256:' + 'c'.repeat(64),
          }],
        },
      ]);
    },
  });
  assert.equal(res.status, 'available');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://api.github.com/repos/owner-demo/bridge-demo/releases?per_page=30');
  assert.equal(seen[0].headers.Accept, 'application/vnd.github+json');
  assert.equal(seen[0].headers.Authorization, undefined);
});

test('lookupCombined：GitHub 明确回答已是最新时不回退查服务端', async () => {
  let serverCalls = 0;
  const res = await macSelfUpdate.lookupCombined({
    githubRepo: 'owner-demo/bridge-demo',
    current: '2026.12.01.0000',
    arch: 'arm64',
    fetchImpl: async () => fakeResponse([
      {
        draft: false,
        prerelease: false,
        assets: [{
          name: 'Bridge-mac-arm64-2026.12.01.0000.zip',
          browser_download_url: 'https://example.invalid/a.zip',
          digest: 'sha256:' + 'a'.repeat(64),
        }],
      },
    ]),
    fetchServerJson: async () => { serverCalls += 1; return { version: '2026.12.99.0000' }; },
  });
  assert.equal(res.status, 'latest');
  assert.equal(res.source, 'github');
  assert.equal(serverCalls, 0);
});

test('lookupCombined：GitHub 网络错 / 5xx / 403 / 429 时回退服务端；404 不回退', async () => {
  for (const scenario of [
    async () => { throw new Error('ECONNRESET'); },
    async () => fakeResponse('rate limit', { status: 403, ok: false }),
    async () => fakeResponse('too many', { status: 429, ok: false }),
    async () => fakeResponse('bad gateway', { status: 502, ok: false }),
  ]) {
    let serverCalls = 0;
    const res = await macSelfUpdate.lookupCombined({
      githubRepo: 'owner-demo/bridge-demo',
      current: '2026.11.01.0000',
      arch: 'arm64',
      fetchImpl: scenario,
      fetchServerJson: async () => {
        serverCalls += 1;
        return { version: '2026.12.05.0000', downloadPath: '/client/mac/download', sha256: 'd'.repeat(64) };
      },
    });
    assert.equal(serverCalls, 1);
    assert.equal(res.status, 'available');
    assert.equal(res.source, 'server');
    assert.equal(res.latest.source, 'server');
    assert.equal(res.latest.version, '2026.12.05.0000');
  }

  let calls404 = 0;
  await assert.rejects(
    macSelfUpdate.lookupCombined({
      githubRepo: 'owner-demo/bridge-demo',
      current: '2026.11.01.0000',
      arch: 'arm64',
      fetchImpl: async () => fakeResponse('not found', { status: 404, ok: false }),
      fetchServerJson: async () => { calls404 += 1; return {}; },
    }),
    /404/,
  );
  assert.equal(calls404, 0);
});

test('lookupCombined：githubRepo 为空时直接查服务端', async () => {
  let ghCalls = 0;
  let srvCalls = 0;
  const res = await macSelfUpdate.lookupCombined({
    githubRepo: '',
    current: '2026.11.01.0000',
    fetchImpl: async () => { ghCalls += 1; return fakeResponse([]); },
    fetchServerJson: async () => { srvCalls += 1; return { version: '2026.12.02.0000', downloadPath: '/client/mac/download' }; },
  });
  assert.equal(ghCalls, 0);
  assert.equal(srvCalls, 1);
  assert.equal(res.status, 'available');
  assert.equal(res.source, 'server');
});

// ── 4. 目标 bundle 路径与可写性检查 ──

test('findCurrentAppBundle & checkTargetBundle：拦截 AppTranslocation、只读卷、不可写与非 .app', () => {
  const dir = makeTempDir();
  try {
    const appDir = path.join(dir, 'Bridge.app');
    const exe = path.join(appDir, 'Contents', 'MacOS', 'Bridge');
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    assert.equal(macSelfUpdate.findCurrentAppBundle(exe), path.resolve(appDir));
    assert.equal(macSelfUpdate.findCurrentAppBundle(path.join(dir, 'plain-bin')), '');

    // 非 .app
    assert.equal(macSelfUpdate.checkTargetBundle({ bundlePath: '' }).code, 'not-app-bundle');

    // AppTranslocation
    const trans = macSelfUpdate.checkTargetBundle({
      bundlePath: '/private/var/folders/xx/T/AppTranslocation/ABCD/d/Bridge.app',
    });
    assert.equal(trans.ok, false);
    assert.equal(trans.code, 'translocated');

    // 只读卷（hook 或 EROFS）
    const ro1 = macSelfUpdate.checkTargetBundle({ bundlePath: appDir, isReadOnlyVolume: () => true });
    assert.equal(ro1.ok, false);
    assert.equal(ro1.code, 'read-only-volume');

    const ro2 = macSelfUpdate.checkTargetBundle({
      bundlePath: appDir,
      fsImpl: { constants: fs.constants, accessSync() { throw Object.assign(new Error('ro'), { code: 'EROFS' }); } },
    });
    assert.equal(ro2.ok, false);
    assert.equal(ro2.code, 'read-only-volume');

    // 不可写
    const nw = macSelfUpdate.checkTargetBundle({
      bundlePath: appDir,
      fsImpl: { constants: fs.constants, accessSync() { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } },
    });
    assert.equal(nw.ok, false);
    assert.equal(nw.code, 'not-writable');

    // 正常可写
    const ok = macSelfUpdate.checkTargetBundle({ bundlePath: appDir });
    assert.equal(ok.ok, true);
    assert.equal(ok.bundlePath, appDir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 5. 解压布局与符号链接逃逸检查 ──

test('extractAndCheckBundle：校验 ditto 布局，忽略 __MACOSX，拒绝多余项与外部符号链接', async () => {
  const dir = makeTempDir();
  try {
    const extractDir = path.join(dir, 'ext');
    // 正常结构（含 __MACOSX）
    const okPath = await macSelfUpdate.extractAndCheckBundle({
      zipFile: path.join(dir, 'pkg.zip'),
      extractDir,
      execFileImpl: async (file, args) => {
        assert.equal(file, '/usr/bin/ditto');
        assert.deepEqual(args.slice(0, 2), ['-x', '-k']);
        makeFakeBundle(args[3]);
        fs.mkdirSync(path.join(args[3], '__MACOSX'), { recursive: true });
        return { stdout: '', stderr: '' };
      },
    });
    assert.equal(okPath, path.join(extractDir, 'Bridge.app'));

    // 顶层多出一个文件 → 拒绝
    await assert.rejects(
      macSelfUpdate.extractAndCheckBundle({
        zipFile: path.join(dir, 'pkg.zip'),
        extractDir,
        execFileImpl: async (_file, args) => {
          makeFakeBundle(args[3]);
          fs.writeFileSync(path.join(args[3], 'evil.sh'), '#!/bin/sh\n');
          return { stdout: '', stderr: '' };
        },
      }),
      (e) => e.code === 'bad-archive-layout',
    );

    // 顶层 Bridge.app 是符号链接 → 拒绝（用虚拟 fsImpl 跨平台测试，不依赖 Windows 管理员符号链接权限）
    const fakeFsSymlinkTop = {
      rmSync() {},
      mkdirSync() {},
      readdirSync: () => ['Bridge.app'],
      lstatSync: () => ({ isSymbolicLink: () => true, isDirectory: () => false }),
    };
    await assert.rejects(
      macSelfUpdate.extractAndCheckBundle({
        zipFile: 'pkg.zip',
        extractDir: path.join(dir, 'ext2'),
        execFileImpl: async () => ({ stdout: '', stderr: '' }),
        fsImpl: fakeFsSymlinkTop,
      }),
      (e) => e.code === 'bad-archive-layout',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('assertNoEscapingSymlinks：允许包内相对符号链接，拒绝指向包外的相对/绝对/链式符号链接', () => {
  const root = path.resolve('/fake/stage/Bridge.app');
  const contents = path.join(root, 'Contents');
  const frameworks = path.join(contents, 'Frameworks');

  // 包内合法符号链接
  const goodFs = {
    realpathSync: (p) => (p === path.join(frameworks, 'Current') ? path.join(frameworks, 'A') : p),
    readdirSync: (d) => {
      if (d === root) return ['Contents'];
      if (d === contents) return ['Frameworks'];
      if (d === frameworks) return ['Current', 'A'];
      return [];
    },
    lstatSync: (p) => ({
      isSymbolicLink: () => p === path.join(frameworks, 'Current'),
      isDirectory: () => p === contents || p === frameworks || p === path.join(frameworks, 'A'),
    }),
    readlinkSync: () => 'A',
  };
  assert.doesNotThrow(() => macSelfUpdate.assertNoEscapingSymlinks(root, goodFs));

  // 相对路径逃逸
  const relEscapeFs = {
    ...goodFs,
    readlinkSync: () => '../../../../etc/passwd',
  };
  assert.throws(() => macSelfUpdate.assertNoEscapingSymlinks(root, relEscapeFs), (e) => e.code === 'symlink-escape');

  // 绝对路径逃逸
  const absEscapeFs = {
    ...goodFs,
    readlinkSync: () => '/etc/passwd',
  };
  assert.throws(() => macSelfUpdate.assertNoEscapingSymlinks(root, absEscapeFs), (e) => e.code === 'symlink-escape');

  // 链式符号链接 realpath 逃逸（词法看似在包内，但 realpath 逃出包外）
  const chainEscapeFs = {
    ...goodFs,
    readlinkSync: () => 'A',
    realpathSync: (p) => (p === root ? root : path.resolve('/outside/secret')),
  };
  assert.throws(() => macSelfUpdate.assertNoEscapingSymlinks(root, chainEscapeFs), (e) => e.code === 'symlink-escape');
});

// ── 6. 新包校验（CFBundleIdentifier / 版本防降级 / codesign / DR / quarantine 顺序）──

test('verifyNewBundle：按序校验全部项，全部通过后才清 com.apple.quarantine', async () => {
  const dir = makeTempDir();
  try {
    const curApp = makeFakeBundle(path.join(dir, 'cur'), { version: '2026.11.01.0000' });
    const newApp = makeFakeBundle(path.join(dir, 'new'), { version: '2026.12.01.0000' });
    const calls = [];
    const res = await macSelfUpdate.verifyNewBundle({
      currentBundlePath: curApp,
      newBundlePath: newApp,
      expectedVersion: '2026.12.01.0000',
      currentVersion: '2026.11.01.0000',
      execFileImpl: async (file, args) => {
        calls.push([file, ...args]);
        if (file === '/usr/bin/plutil') return { stdout: JSON.stringify({ CFBundleIdentifier: 'io.github.claude-bridge' }), stderr: '' };
        if (file === '/usr/bin/codesign' && args[0] === '-d') return { stdout: '', stderr: VALID_DR };
        return { stdout: '', stderr: '' };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.bundleId, 'io.github.claude-bridge');
    assert.equal(res.version, '2026.12.01.0000');

    // 验证顺序：xattr 必须是最后一步
    const order = calls.map((c) => `${path.basename(c[0])}:${c[1]}`);
    assert.deepEqual(order, [
      'plutil:-convert',
      'plutil:-convert',
      'codesign:--verify',
      'codesign:-d',
      'codesign:-v',
      'xattr:-dr',
    ]);
    assert.ok(calls[4].some((a) => a.startsWith('-R=identifier "io.github.claude-bridge"')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyNewBundle：各项失败均拒绝，且失败时不调用 xattr', async () => {
  const dir = makeTempDir();
  try {
    const curApp = makeFakeBundle(path.join(dir, 'cur'), { version: '2026.12.01.0000' });
    const newApp = makeFakeBundle(path.join(dir, 'new'), { version: '2026.12.05.0000' });

    const runCase = async (override, opts = {}) => {
      let xattrCalled = false;
      const res = await macSelfUpdate.verifyNewBundle({
        currentBundlePath: curApp,
        newBundlePath: newApp,
        expectedVersion: opts.expectedVersion || '2026.12.05.0000',
        currentVersion: opts.currentVersion || '2026.12.01.0000',
        execFileImpl: async (file, args) => {
          if (file === '/usr/bin/xattr') xattrCalled = true;
          return override(file, args);
        },
      });
      assert.equal(xattrCalled, false, '校验失败绝不能清 quarantine');
      return res;
    };

    // Bundle ID 不一致
    const badId = await runCase(async (file, args) => {
      if (file === '/usr/bin/plutil') {
        const isNew = args[4].includes(path.join(dir, 'new'));
        return { stdout: JSON.stringify({ CFBundleIdentifier: isNew ? 'com.evil.other' : 'io.github.claude-bridge' }), stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });
    assert.equal(badId.code, 'bundle-id-mismatch');

    // 版本号与预期不符
    const badVer = await runCase(async (file) => {
      if (file === '/usr/bin/plutil') return { stdout: JSON.stringify({ CFBundleIdentifier: 'io.github.claude-bridge' }), stderr: '' };
      return { stdout: '', stderr: '' };
    }, { expectedVersion: '2026.12.99.0000' });
    assert.equal(badVer.code, 'version-mismatch');

    // 降级（新包版本 <= 当前版本）
    const downgrade = await runCase(async (file) => {
      if (file === '/usr/bin/plutil') return { stdout: JSON.stringify({ CFBundleIdentifier: 'io.github.claude-bridge' }), stderr: '' };
      return { stdout: '', stderr: '' };
    }, { expectedVersion: '2026.12.05.0000', currentVersion: '2026.12.05.0000' });
    assert.equal(downgrade.code, 'version-downgrade');

    // codesign --verify 失败
    const badSig = await runCase(async (file, args) => {
      if (file === '/usr/bin/plutil') return { stdout: JSON.stringify({ CFBundleIdentifier: 'io.github.claude-bridge' }), stderr: '' };
      if (file === '/usr/bin/codesign' && args[0] === '--verify') throw new Error('invalid signature');
      return { stdout: '', stderr: '' };
    });
    assert.equal(badSig.code, 'codesign-verify-failed');

    // 临时签名（cdhash DR）→ 拒绝一键替换并标记 fallbackManual: true
    const adhoc = await runCase(async (file, args) => {
      if (file === '/usr/bin/plutil') return { stdout: JSON.stringify({ CFBundleIdentifier: 'io.github.claude-bridge' }), stderr: '' };
      if (file === '/usr/bin/codesign' && args[0] === '-d') {
        return { stdout: '', stderr: 'designated => cdhash H"0123456789abcdef0123456789abcdef01234567"' };
      }
      return { stdout: '', stderr: '' };
    });
    assert.equal(adhoc.code, 'adhoc-signature');
    assert.equal(adhoc.fallbackManual, true);

    // DR 主体不匹配
    const badDr = await runCase(async (file, args) => {
      if (file === '/usr/bin/plutil') return { stdout: JSON.stringify({ CFBundleIdentifier: 'io.github.claude-bridge' }), stderr: '' };
      if (file === '/usr/bin/codesign' && args[0] === '-d') return { stdout: '', stderr: VALID_DR };
      if (file === '/usr/bin/codesign' && args[0] === '-v') throw new Error('requirement not satisfied');
      return { stdout: '', stderr: '' };
    });
    assert.equal(badDr.code, 'dr-mismatch');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 7. 脱离主进程的 bash 辅助脚本检查与静态语法验证 ──

function findBashBinary() {
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files\\Git\\bin\\bash.exe',
        'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
        'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
      ]
    : ['/bin/bash', '/usr/bin/bash'];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return '';
}

test('buildHelperScript：纯 LF、bash 3.2 ${VAR} 写法、全路径双引号、关键步骤与 bash -n 静态检查', () => {
  const script = macSelfUpdate.buildHelperScript();
  assert.ok(script.startsWith('#!/bin/bash\n'));
  assert.equal(script.includes('\r'), false, '辅助脚本必须是纯 LF 换行');

  // 不允许 $VAR 紧跟中文/全角标点（bash 3.2 陷阱）
  assert.equal(/\$[A-Za-z_][A-Za-z0-9_]*[（），。：；！？「」\u4e00-\u9fff]/.test(script), false);

  // 关键路径变量全部双引号包裹
  for (const v of ['TARGET_APP', 'NEW_APP', 'BACKUP_DIR', 'BACKUP_APP', 'LOG_FILE', 'OK_MARKER', 'STAGE_DIR']) {
    assert.ok(script.includes(`"\${${v}}"`), `缺少双引号保护的 \${${v}}`);
  }

  // 关键逻辑：60s 等退出、备份到 BACKUP_DIR、只留最近一份备份、open 启动、20s 检测崩溃回滚且存活不回滚
  assert.match(script, /WAIT_SEC.*-ge 60/);
  assert.match(script, /BACKUP_APP="\$\{BACKUP_DIR\}\/Bridge-\$\{OLD_VERSION\}\.app"/);
  assert.match(script, /for item in "\$\{BACKUP_DIR\}"\/Bridge-\*\.app/);
  assert.match(script, /open "\$\{TARGET_APP\}"/);
  assert.match(script, /CHECK_SEC.*-lt 20/);
  assert.match(script, /rollback/);
  assert.match(script, /不回滚/);

  // 若环境中的 bash 可正常启动，做真实 bash -n 静态语法检查
  const bashBin = findBashBinary();
  if (bashBin && childProcess.spawnSync(bashBin, ['-c', ':'], { encoding: 'utf8' }).status === 0) {
    const dir = makeTempDir();
    try {
      const f = path.join(dir, 'apply-update.sh');
      fs.writeFileSync(f, script, 'utf8');
      const r = childProcess.spawnSync(bashBin, ['-n', f], { encoding: 'utf8' });
      assert.equal(r.status, 0, `bash -n 语法检查失败：${r.stderr}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

// ── 8. createFlow 端到端流程测试 ──

function makeFlowHarness({
  current = '2026.11.01.0000',
  githubRepo = 'owner-demo/bridge-demo',
  baseUrl = 'https://bridge.example.invalid/d/secret-token-123456',
  fetchImpl,
  execFileImpl,
  spawnImpl,
  dialogImpl,
  isReadOnlyVolume = null,
  bundlePath,
} = {}) {
  const root = makeTempDir();
  const userData = path.join(root, 'userData');
  const temp = path.join(root, 'temp');
  const downloads = path.join(root, 'downloads');
  const curBundle = bundlePath !== undefined ? bundlePath : makeFakeBundle(path.join(root, 'Apps'), { version: current });
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(temp, { recursive: true });
  fs.mkdirSync(downloads, { recursive: true });

  let updateState = { state: 'none' };
  const boxes = [];
  const openedExternal = [];
  const revealed = [];
  const spawned = [];
  const logs = [];
  const updatedNotices = [];
  let quitCount = 0;
  let trayChanges = 0;
  let curBase = baseUrl;
  let curVer = current;

  const flow = macSelfUpdate.createFlow({
    platform: 'darwin',
    arch: 'arm64',
    pid: 43210,
    githubRepo,
    bundlePath: curBundle,
    isReadOnlyVolume,
    app: {
      getPath(k) {
        if (k === 'userData') return userData;
        if (k === 'temp') return temp;
        if (k === 'downloads') return downloads;
        if (k === 'exe') return path.join(curBundle, 'Contents', 'MacOS', 'Bridge');
        return root;
      },
    },
    dialog: {
      async showMessageBox(opts) {
        boxes.push(opts);
        if (dialogImpl) return dialogImpl(opts, boxes.length - 1);
        return { response: 0 };
      },
    },
    shell: {
      async openExternal(url) { openedExternal.push(url); },
      showItemInFolder(f) { revealed.push(f); },
    },
    state: () => updateState,
    setState: (s) => { updateState = s; },
    record: (check, { quiet = false } = {}) => macApp.manualUpdate({
      check,
      set: (s) => { updateState = s; return s; },
      current: () => updateState,
      notify: quiet ? null : () => {},
    }),
    version: () => curVer,
    base: () => curBase,
    fetchImpl,
    execFileImpl,
    spawnImpl: (file, args) => {
      spawned.push({ file, args });
      if (spawnImpl) return spawnImpl(file, args);
      return { pid: 99999 };
    },
    onUpdated: (n) => updatedNotices.push(n),
    onQuit: () => { quitCount += 1; },
    onChange: () => { trayChanges += 1; },
    log: (m) => logs.push(m),
  });

  return {
    root, userData, temp, downloads, curBundle,
    flow, boxes, openedExternal, revealed, spawned, logs, updatedNotices,
    getState: () => updateState,
    getQuitCount: () => quitCount,
    getTrayChanges: () => trayChanges,
    setBase: (b) => { curBase = b; },
    setVersion: (v) => { curVer = v; },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('createFlow：非 macOS 平台返回空操作', async () => {
  const flow = macSelfUpdate.createFlow({ platform: 'win32' });
  assert.equal(await flow.poll(), null);
  assert.equal(flow.trayItem(), null);
  assert.deepEqual(await flow.open(), { ok: false });
  assert.deepEqual(await flow.checkNow(), { ok: false });
  assert.equal(flow.registerIpc({}), false);
  assert.deepEqual(flow.onStartup(), { updated: false });
});

test('createFlow：GitHub 一键更新主路径（确认弹窗 → 下载到临时目录 → 校验 → 拉起脚本 → 退出）', async () => {
  const zipBytes = Buffer.from('PK-fake-zip-payload-v2');
  const zipSha = sha(zipBytes);
  const trayPhases = [];
  const h = makeFlowHarness({
    fetchImpl: async (url) => {
      if (url.includes('api.github.com')) {
        return fakeResponse([{
          draft: false,
          prerelease: true,
          assets: [{
            name: 'Bridge-mac-arm64-2026.12.10.1200.zip',
            browser_download_url: 'https://objects.example.invalid/Bridge-mac-arm64-2026.12.10.1200.zip',
            digest: 'sha256:' + zipSha,
          }],
        }]);
      }
      if (url.includes('objects.example.invalid')) {
        trayPhases.push(h.flow.trayItem()?.label);
        return fakeResponse(zipBytes);
      }
      throw new Error('unexpected url: ' + url);
    },
    execFileImpl: async (file, args) => {
      if (file === '/usr/bin/ditto') {
        trayPhases.push(h.flow.trayItem()?.label);
        makeFakeBundle(args[3], { version: '2026.12.10.1200' });
        return { stdout: '', stderr: '' };
      }
      if (file === '/usr/bin/plutil') return { stdout: JSON.stringify({ CFBundleIdentifier: 'io.github.claude-bridge' }), stderr: '' };
      if (file === '/usr/bin/codesign' && args[0] === '-d') return { stdout: '', stderr: VALID_DR };
      return { stdout: '', stderr: '' };
    },
  });

  try {
    await h.flow.poll();
    assert.equal(h.flow.trayItem().label, 'Bridge 2026.12.10.1200 可更新');
    assert.equal(h.flow.trayItem().sub, '点击一键更新并重启');

    const res = await h.flow.open();
    assert.equal(res.ok, true);
    assert.equal(res.launching, true);

    // 确认弹窗内容：当前 → 新版、来源 GitHub、说明退出重开与中断操作、按钮「更新并重启」「稍后」
    assert.equal(h.boxes.length, 1);
    assert.match(h.boxes[0].detail, /2026\.11\.01\.0000/);
    assert.match(h.boxes[0].detail, /2026\.12\.10\.1200/);
    assert.match(h.boxes[0].detail, /GitHub/);
    assert.match(h.boxes[0].detail, /退出并自动重新打开/);
    assert.match(h.boxes[0].detail, /中断/);
    assert.deepEqual(h.boxes[0].buttons, ['更新并重启', '稍后']);

    // 下载到 temp 目录（不污染 downloads 目录）
    assert.deepEqual(fs.readdirSync(h.downloads), []);
    assert.ok(fs.existsSync(path.join(h.temp, 'bridge-update-2026.12.10.1200', 'apply-update.sh')));

    // 托盘阶段文案经过「正在下载」「正在校验」「正在重启更新」
    assert.ok(trayPhases.some((l) => l && l.includes('正在下载')));
    assert.ok(trayPhases.some((l) => l && l.includes('正在校验')));
    assert.ok(h.flow.trayItem().label.includes('正在重启更新'));

    // 拉起脱离主进程的 /bin/bash 且调用真实退出 onQuit
    assert.equal(h.spawned.length, 1);
    assert.equal(h.spawned[0].file, '/bin/bash');
    assert.equal(h.spawned[0].args[1], '43210');
    assert.equal(h.spawned[0].args[2], h.curBundle);
    assert.equal(h.spawned[0].args[4], path.join(h.userData, 'update-backup'));
    assert.equal(h.spawned[0].args[5], path.join(h.userData, 'logs', 'update.log'));
    assert.equal(h.spawned[0].args[7], '2026.12.10.1200');
    assert.equal(h.getQuitCount(), 1);

    // 写下了 update-pending.json 与 update.log
    const pending = JSON.parse(fs.readFileSync(path.join(h.userData, 'update-pending.json'), 'utf8'));
    assert.equal(pending.from, '2026.11.01.0000');
    assert.equal(pending.to, '2026.12.10.1200');
    assert.ok(fs.existsSync(path.join(h.userData, 'logs', 'update.log')));
  } finally {
    h.cleanup();
  }
});

test('createFlow：重入保护（下载进行中再点 open / checkNow 直接返回 busy）', async () => {
  const zipBytes = Buffer.from('PK-slow-zip');
  let releaseDownload;
  const h = makeFlowHarness({
    fetchImpl: async (url) => {
      if (url.includes('api.github.com')) {
        return fakeResponse([{
          draft: false,
          prerelease: false,
          assets: [{
            name: 'Bridge-mac-arm64-2026.12.10.1200.zip',
            browser_download_url: 'https://objects.example.invalid/slow.zip',
            digest: 'sha256:' + sha(zipBytes),
          }],
        }]);
      }
      await new Promise((r) => { releaseDownload = r; });
      return fakeResponse(zipBytes);
    },
    execFileImpl: async (file, args) => {
      if (file === '/usr/bin/ditto') makeFakeBundle(args[3], { version: '2026.12.10.1200' });
      if (file === '/usr/bin/plutil') return { stdout: JSON.stringify({ CFBundleIdentifier: 'io.github.claude-bridge' }), stderr: '' };
      if (file === '/usr/bin/codesign' && args[0] === '-d') return { stdout: '', stderr: VALID_DR };
      return { stdout: '', stderr: '' };
    },
  });

  try {
    await h.flow.poll();
    const p1 = h.flow.open();
    // 等待进入 downloading
    while (!releaseDownload) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(await h.flow.open(), { ok: true, busy: true });
    assert.deepEqual(await h.flow.checkNow(), { ok: true, busy: true });
    assert.equal(h.flow.trayItem().disabled, true);
    releaseDownload();
    const r1 = await p1;
    assert.equal(r1.launching, true);
  } finally {
    h.cleanup();
  }
});

test('createFlow：无 digest、AppTranslocation、临时签名均退回手动流程并说明原因', async () => {
  // 1) 无 digest → 退回手动流程并走外部浏览器打开下载链接
  const h1 = makeFlowHarness({
    fetchImpl: async () => fakeResponse([{
      draft: false,
      prerelease: false,
      assets: [{
        name: 'Bridge-mac-arm64-2026.12.10.1200.zip',
        browser_download_url: 'https://objects.example.invalid/no-digest.zip',
      }],
    }]),
  });
  try {
    await h1.flow.poll();
    const res = await h1.flow.open();
    assert.equal(res.manual, true);
    assert.equal(res.started, true);
    assert.match(h1.boxes[0].detail, /校验码/);
    assert.deepEqual(h1.openedExternal, ['https://objects.example.invalid/no-digest.zip']);
    assert.equal(h1.spawned.length, 0);
  } finally {
    h1.cleanup();
  }

  // 2) AppTranslocation → 退回手动流程
  const h2 = makeFlowHarness({
    bundlePath: '/private/var/folders/x/T/AppTranslocation/UUID/d/Bridge.app',
    dialogImpl: async () => ({ response: 1 }), // 选「稍后」
    fetchImpl: async () => fakeResponse([{
      draft: false,
      prerelease: false,
      assets: [{
        name: 'Bridge-mac-arm64-2026.12.10.1200.zip',
        browser_download_url: 'https://objects.example.invalid/ok.zip',
        digest: 'sha256:' + 'e'.repeat(64),
      }],
    }]),
  });
  try {
    await h2.flow.poll();
    const res = await h2.flow.open();
    assert.equal(res.manual, true);
    assert.equal(res.started, false);
    assert.match(h2.boxes[0].detail, /App Translocation/);
    assert.equal(h2.spawned.length, 0);
  } finally {
    h2.cleanup();
  }

  // 3) 当前应用是临时签名（cdhash DR）→ 校验后退回手动流程
  const zipBytes = Buffer.from('PK-adhoc');
  const h3 = makeFlowHarness({
    dialogImpl: async (_opts, idx) => ({ response: idx === 0 ? 0 : 1 }),
    fetchImpl: async (url) => {
      if (url.includes('api.github.com')) {
        return fakeResponse([{
          draft: false,
          prerelease: false,
          assets: [{
            name: 'Bridge-mac-arm64-2026.12.10.1200.zip',
            browser_download_url: 'https://objects.example.invalid/ok.zip',
            digest: 'sha256:' + sha(zipBytes),
          }],
        }]);
      }
      return fakeResponse(zipBytes);
    },
    execFileImpl: async (file, args) => {
      if (file === '/usr/bin/ditto') makeFakeBundle(args[3], { version: '2026.12.10.1200' });
      if (file === '/usr/bin/plutil') return { stdout: JSON.stringify({ CFBundleIdentifier: 'io.github.claude-bridge' }), stderr: '' };
      if (file === '/usr/bin/codesign' && args[0] === '-d') return { stdout: '', stderr: 'designated => cdhash H"deadbeef"' };
      return { stdout: '', stderr: '' };
    },
  });
  try {
    await h3.flow.poll();
    const res = await h3.flow.open();
    assert.equal(res.manual, true);
    assert.equal(h3.boxes.length, 2);
    assert.match(h3.boxes[1].detail, /临时签名/);
    assert.equal(h3.spawned.length, 0);
  } finally {
    h3.cleanup();
  }
});

test('createFlow：sha256 不匹配时删掉临时文件并报错，不解压不启动脚本', async () => {
  let execCalls = 0;
  const h = makeFlowHarness({
    fetchImpl: async (url) => {
      if (url.includes('api.github.com')) {
        return fakeResponse([{
          draft: false,
          prerelease: false,
          assets: [{
            name: 'Bridge-mac-arm64-2026.12.10.1200.zip',
            browser_download_url: 'https://objects.example.invalid/tampered.zip',
            digest: 'sha256:' + '0'.repeat(64),
          }],
        }]);
      }
      return fakeResponse(Buffer.from('tampered-bytes'));
    },
    execFileImpl: async () => { execCalls += 1; return { stdout: '', stderr: '' }; },
  });
  try {
    await h.flow.poll();
    const res = await h.flow.open();
    assert.equal(res.ok, false);
    assert.equal(execCalls, 0);
    assert.equal(h.spawned.length, 0);
    assert.equal(fs.existsSync(path.join(h.temp, 'bridge-update-2026.12.10.1200')), false);
    assert.equal(h.boxes.length, 2);
    assert.equal(h.boxes[1].type, 'error');
  } finally {
    h.cleanup();
  }
});

test('createFlow：GitHub 503 回退服务端并走同一套校验与一键替换；错误文案抹掉 /d/<token>', async () => {
  const zipBytes = Buffer.from('PK-server-zip');
  const secretToken = 'secret-token-987654';
  const h = makeFlowHarness({
    baseUrl: `https://bridge.example.invalid/d/${secretToken}`,
    fetchImpl: async (url) => {
      if (url.includes('api.github.com')) return fakeResponse('down', { status: 503, ok: false });
      if (url.includes('/client/mac/version')) {
        return fakeResponse({
          version: '2026.12.15.0900',
          downloadPath: '/client/mac/download',
          fileName: 'Bridge-mac-arm64-2026.12.15.0900.zip',
          sha256: sha(zipBytes),
        });
      }
      if (url.endsWith('/client/mac/download')) {
        throw new Error(`network fail at https://bridge.example.invalid/d/${secretToken}/client/mac/download`);
      }
      throw new Error('unexpected: ' + url);
    },
  });

  try {
    await h.flow.poll();
    const res = await h.flow.open();
    assert.equal(res.ok, false);
    // 确认弹窗里来源显示「服务器」
    assert.match(h.boxes[0].detail, /服务器/);
    // 报错弹窗、日志、update.log 全都不含真实令牌
    assert.equal(res.error.includes(secretToken), false);
    assert.equal(h.boxes[1].detail.includes(secretToken), false);
    assert.equal(h.logs.join('\n').includes(secretToken), false);
    const updateLog = fs.readFileSync(path.join(h.userData, 'logs', 'update.log'), 'utf8');
    assert.equal(updateLog.includes(secretToken), false);
  } finally {
    h.cleanup();
  }
});

test('createFlow.onStartup：写就绪标记、清理旧标记，升级成功弹通知，回滚不弹升级成功通知', () => {
  const h = makeFlowHarness({ current: '2026.12.10.1200' });
  try {
    // 预设一个旧版标记与待确认更新
    fs.writeFileSync(path.join(h.userData, 'update-ok-2026.11.01.0000'), '1', 'utf8');
    fs.writeFileSync(path.join(h.userData, 'update-pending.json'), JSON.stringify({
      from: '2026.11.01.0000',
      to: '2026.12.10.1200',
      source: 'github',
      at: Date.now(),
    }), 'utf8');

    const r1 = h.flow.onStartup();
    assert.equal(r1.updated, true);
    assert.equal(r1.from, '2026.11.01.0000');
    assert.equal(r1.to, '2026.12.10.1200');
    assert.ok(fs.existsSync(path.join(h.userData, 'update-ok-2026.12.10.1200')));
    assert.equal(fs.existsSync(path.join(h.userData, 'update-ok-2026.11.01.0000')), false);
    assert.equal(fs.existsSync(path.join(h.userData, 'update-pending.json')), false);
    assert.equal(h.updatedNotices.length, 1);
    assert.match(h.updatedNotices[0].title, /已更新到 2026\.12\.10\.1200/);

    // 回滚场景：启动后仍是旧版本 → 不弹升级成功通知
    h.setVersion('2026.11.01.0000');
    fs.writeFileSync(path.join(h.userData, 'update-pending.json'), JSON.stringify({
      from: '2026.11.01.0000',
      to: '2026.12.20.0000',
      source: 'github',
      at: Date.now(),
    }), 'utf8');
    const r2 = h.flow.onStartup();
    assert.equal(r2.updated, false);
    assert.equal(r2.rolledBack, true);
    assert.equal(h.updatedNotices.length, 1);
  } finally {
    h.cleanup();
  }
});

test('英文界面下所有面向用户的弹窗、托盘与通知文案不漏中文', async () => {
  const CJK = /[\u4e00-\u9fff]/;
  i18n.setLang('en');
  const h = makeFlowHarness({
    dialogImpl: async () => ({ response: 1 }),
    fetchImpl: async () => fakeResponse([{
      draft: false,
      prerelease: false,
      assets: [{
        name: 'Bridge-mac-arm64-2026.12.10.1200.zip',
        browser_download_url: 'https://objects.example.invalid/en.zip',
        digest: 'sha256:' + 'f'.repeat(64),
      }],
    }]),
  });
  try {
    await h.flow.poll();
    const tray = h.flow.trayItem();
    assert.equal(CJK.test(tray.label), false, tray.label);
    assert.equal(CJK.test(tray.sub), false, tray.sub);

    await h.flow.open();
    assert.equal(CJK.test(h.boxes[0].message), false, h.boxes[0].message);
    assert.equal(CJK.test(h.boxes[0].detail), false, h.boxes[0].detail);
    for (const b of h.boxes[0].buttons) assert.equal(CJK.test(b), false, b);

    h.setVersion('2026.12.10.1200');
    fs.writeFileSync(path.join(h.userData, 'update-pending.json'), JSON.stringify({
      from: '2026.11.01.0000',
      to: '2026.12.10.1200',
    }), 'utf8');
    h.flow.onStartup();
    assert.equal(CJK.test(h.updatedNotices[0].title), false, h.updatedNotices[0].title);
    assert.equal(CJK.test(h.updatedNotices[0].body), false, h.updatedNotices[0].body);
  } finally {
    i18n.setLang('zh');
    h.cleanup();
  }
});
