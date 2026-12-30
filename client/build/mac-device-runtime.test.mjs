// mac-device-runtime.mjs 的测试：提交的清单必须等于现算的闭包——服务端源码的 import 变了、清单忘了更新，这里就红。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { pathToFileURL } from 'node:url';
import { computeClosure, scanImports, stripComments, parseManifest, formatManifest, forbiddenReason, globMatch, FORBIDDEN, MANIFEST_PATH, STUB_ROOT, STUBS, ENTRIES, REPO_ROOT } from './mac-device-runtime.mjs';

// 用内存里的假 src 目录测失败路径，不依赖真实源码长什么样
const fakeSrc = (files) => ({
  srcRoot: '/fake/src',
  readFile: (abs) => {
    const rel = abs.replaceAll(path.sep, '/').replace(/^\/fake\/src\//, '');
    if (!(rel in files)) throw new Error('ENOENT ' + rel);
    return files[rel];
  },
});

test('提交的清单与现算的闭包一致', () => {
  const { files, dynamic } = computeClosure();
  const committed = parseManifest(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  assert.deepEqual(committed, files, '清单过期了：node client/build/mac-device-runtime.mjs 重新生成并提交');
  assert.deepEqual(dynamic, [], '闭包里有看不出目标的动态 import，清单可能不完整');
});

test('清单里的文件都真实存在、入口在清单里、已排序且无重复', () => {
  const list = parseManifest(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  for (const f of list) assert.ok(fs.existsSync(path.join(REPO_ROOT, 'src', ...f.split('/'))), f);
  for (const e of ENTRIES) assert.ok(list.includes(e), e);
  assert.deepEqual(list, [...new Set(list)].sort());
});

test('清单只含 .mjs 源码，不含测试', () => {
  for (const f of parseManifest(fs.readFileSync(MANIFEST_PATH, 'utf8'))) {
    assert.ok(f.endsWith('.mjs'), f);
    assert.ok(!/\.test\./.test(f), f);
  }
});

test('清单文本：忽略注释、空行与 CRLF', () => {
  assert.deepEqual(parseManifest('# x\r\na.mjs\r\n\r\nb/c.mjs\r\n'), ['a.mjs', 'b/c.mjs']);
  assert.deepEqual(parseManifest(formatManifest(['a.mjs', 'b.mjs'])), ['a.mjs', 'b.mjs']);
});

test('scanImports：静态、重导出、副作用导入、写死字符串的动态 import；注释里的不算', () => {
  const src = [
    "import a from './a.mjs';",
    "import { b,",
    "  c } from \"./b.mjs\";",
    "import * as d from 'node:fs';",
    "export { x } from './x.mjs';",
    "export * from './y.mjs';",
    "import './side.mjs';",
    "// import z from './commented.mjs';",
    "/* import w from './block.mjs'; */",
    "const u = 'http://example.com/a.mjs'; // import q from './tail.mjs'",
    "const m = await import('./dyn.mjs');",
    "const n = await import(`./${name}.mjs`);",
  ].join('\n');
  const { specs, dynamic } = scanImports(src);
  assert.deepEqual(specs.sort(), ['./a.mjs', './b.mjs', './dyn.mjs', './side.mjs', './x.mjs', './y.mjs', 'node:fs']);
  assert.equal(dynamic.length, 1);
  assert.match(dynamic[0], /import\(`/);
});

test('stripComments：字符串里的 // 不被当成注释', () => {
  assert.match(stripComments("const u = 'a//b'; // tail"), /'a\/\/b'/);
  assert.doesNotMatch(stripComments("x // import './no.mjs'"), /no\.mjs/);
});

test('闭包：沿相对 import 走，node: 内置跳过', () => {
  const r = computeClosure({ ...fakeSrc({
    'e.mjs': "import './sub/a.mjs'; import fs from 'node:fs';",
    'sub/a.mjs': "import '../b.mjs';",
    'b.mjs': 'export const b = 1;',
  }), entries: ['e.mjs'] });
  assert.deepEqual(r.files, ['b.mjs', 'e.mjs', 'sub/a.mjs']);
});

test('第三方包进了闭包：失败并带 import 链', () => {
  assert.throws(() => computeClosure({ ...fakeSrc({
    'e.mjs': "import './a.mjs';",
    'a.mjs': "import sharp from 'sharp';",
  }), entries: ['e.mjs'] }), (err) => /sharp/.test(err.message) && /e\.mjs -> a\.mjs -> sharp/.test(err.message));
});

test('服务端入口 / agent 驱动进了闭包：失败并带 import 链', () => {
  assert.throws(() => computeClosure({ ...fakeSrc({
    'e.mjs': "import './a.mjs';",
    'a.mjs': "import './agents/claude.mjs';",
    'agents/claude.mjs': '',
  }), entries: ['e.mjs'] }), (err) => /agents\/claude\.mjs/.test(err.message) && /e\.mjs -> a\.mjs -> agents\/claude\.mjs/.test(err.message));
  assert.throws(() => computeClosure({ ...fakeSrc({ 'e.mjs': "import './server.mjs';", 'server.mjs': '' }), entries: ['e.mjs'] }), /server\.mjs/);
});

test('import 的文件不存在：失败并带 import 链', () => {
  assert.throws(() => computeClosure({ ...fakeSrc({ 'e.mjs': "import './gone.mjs';" }), entries: ['e.mjs'] }), /gone\.mjs/);
});

test('看不出目标的动态 import 会被记下来', () => {
  const r = computeClosure({ ...fakeSrc({ 'e.mjs': 'const m = await import(file);' }), entries: ['e.mjs'] });
  assert.equal(r.dynamic.length, 1);
  assert.equal(r.dynamic[0].file, 'e.mjs');
});

// ── 禁入规则：mac-device-runtime.mjs 与 stage-mac.sh 的 src_forbidden() 必须同一口径 ──────────────

const STAGE_SH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'stage-mac.sh');
/** 摘出 stage-mac.sh 里 manifest-rules 标记之间的两个函数。 */
const shellRules = () => {
  const text = fs.readFileSync(STAGE_SH, 'utf8').replace(/\r/g, '');
  const m = text.match(/^# >>> manifest-rules\n([\s\S]*?)^# <<< manifest-rules$/m);
  assert.ok(m, 'stage-mac.sh 里找不到 manifest-rules 标记');
  return m[1];
};
/** src_forbidden 里 case 的各条通配（去掉续行符，按 | 拆）。 */
const shellPatterns = () => {
  const m = shellRules().match(/src_forbidden\(\)[^\n]*\n\s*case "\$1" in\n([\s\S]*?)\)\n\s*return 0 ;;/);
  assert.ok(m, '摘不出 src_forbidden 的 case 通配');
  return m[1].replace(/\\\n/g, '').split('|').map((x) => x.trim()).filter(Boolean);
};
const bashAvailable = (() => {
  const r = spawnSync('bash', ['-c', 'echo ok'], { encoding: 'utf8' });
  return !r.error && r.status === 0 && r.stdout.trim() === 'ok';
})();
// 脚本走 stdin（bash -s）、待测路径走环境变量，一行一个：经命令行参数传的话，Windows 上反斜杠会丢
const runBash = (body, lines) => spawnSync('bash', ['-s'], {
  input: `${shellRules()}\nwhile IFS= read -r p; do ${body}; done <<< "$BRIDGE_TEST_LINES"\n`,
  env: { ...process.env, BRIDGE_TEST_LINES: lines.join('\n') },
  encoding: 'utf8',
});

test('禁入规则：规定要拦的都拦住，浏览器实例池与清单里现有的文件不被误伤', () => {
  for (const f of [
    'server.mjs', 'cli.mjs', 'app-server.mjs', 'agents/claude.mjs', 'routes/x.mjs', 'mcp/x.mjs', 'plugins/x.mjs', 'modules/x.mjs',
    'runtime/server-run.mjs', 'runtime/server-setup.mjs', 'runtime/remote-control-desktop.mjs', 'runtime/remote-control-desktop/x.mjs',
    'runtime/claude-cli.mjs', 'runtime/claude-account.mjs', 'runtime/claude-upstream.mjs', 'runtime/claude-providers.mjs',
    'runtime/claude-providers-gemini.mjs', 'runtime/claude-providers-proxy.mjs', 'runtime/codex-cli.mjs', 'runtime/codex-cli/manager.mjs',
    'runtime/agy-driver.mjs', 'runtime/vertex-credentials.mjs', 'runtime/model-hub/pool.mjs',
    'runtime/imagen.mjs', 'runtime/veo-client.mjs', 'runtime/tts-edge.mjs', 'runtime/music-gen.mjs',
  ]) assert.ok(forbiddenReason(f), `应该被拦：${f}`);
  assert.equal(forbiddenReason('runtime/claude-browser.mjs'), '', 'claude-browser.mjs 是浏览器实例池，必须能进包');
  for (const f of parseManifest(fs.readFileSync(MANIFEST_PATH, 'utf8'))) assert.equal(forbiddenReason(f), '', `清单里的 ${f} 命中了禁入规则`);
});

test('globMatch：* 可以跨 /，其余按字面（点不是通配）', () => {
  assert.ok(globMatch('runtime/codex-*', 'runtime/codex-cli/manager.mjs'));
  assert.ok(!globMatch('runtime/codex-*', 'runtime/codexcli.mjs'));
  assert.ok(!globMatch('server.mjs', 'serverXmjs'));
  assert.ok(!globMatch('server.mjs', 'runtime/server.mjs'));
});

test('闭包：设备运行时 import 到模型 / 媒体驱动时失败，浏览器实例池照常放行', () => {
  assert.throws(() => computeClosure({ ...fakeSrc({
    'e.mjs': "import './runtime/claude-cli.mjs';", 'runtime/claude-cli.mjs': '',
  }), entries: ['e.mjs'] }), /claude-cli\.mjs/);
  assert.doesNotThrow(() => computeClosure({ ...fakeSrc({
    'e.mjs': "import './runtime/claude-browser.mjs';", 'runtime/claude-browser.mjs': '',
  }), entries: ['e.mjs'] }));
});

test('stage-mac.sh 的 src_forbidden 与 FORBIDDEN 逐条一致', () => {
  assert.deepEqual([...shellPatterns()].sort(), [...FORBIDDEN].sort(), 'stage-mac.sh 与 mac-device-runtime.mjs 的禁入规则不一致，两边要一起改');
});

test('stage-mac.sh 的 src_forbidden / manifest_line_problem 实跑（有 bash 才跑）', { skip: !bashAvailable && '没有可用的 bash' }, () => {
  const samples = [
    'runtime/claude-browser.mjs', 'config/index.mjs', 'runtime/cdp/page.mjs', 'runtime/web-bridge.mjs',
    'server.mjs', 'runtime/server.mjs', 'routes/a.mjs', 'agents/a.mjs', 'mcp/a.mjs', 'plugins/a.mjs', 'modules/a.mjs',
    'runtime/claude-cli.mjs', 'runtime/claude-account.mjs', 'runtime/claude-upstream.mjs', 'runtime/claude-providers-gemini.mjs',
    'runtime/codex-cli/manager.mjs', 'runtime/agy-x.mjs', 'runtime/vertex-settings.mjs', 'runtime/model-hub/pool.mjs',
    'runtime/imagen-x.mjs', 'runtime/veo-x.mjs', 'runtime/tts-x.mjs', 'runtime/music-x.mjs', 'runtime/remote-control-desktop/a.mjs',
  ];
  const r = runBash('if src_forbidden "$p"; then echo F; else echo -; fi', samples);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n'), samples.map((f) => (forbiddenReason(f) ? 'F' : '-')));

  // 清单里的行：合规的返回空，其余都要被拒
  const okLines = ['runtime/ok.mjs', 'a/b/c.mjs'];
  const badLines = ['../x.mjs', 'a/../x.mjs', 'a/..', '..', '/etc/passwd', 'C:/x.mjs', 'a\\b.mjs', './a.mjs', 'a//b.mjs', 'a/./b.mjs', 'a/', 'a b.mjs'];
  const all = [...okLines, ...badLines];
  const p = runBash('echo "[$(manifest_line_problem "$p")]"', all);
  assert.equal(p.status, 0, p.stderr);
  const got = p.stdout.trim().split('\n');
  all.forEach((line, i) => {
    if (okLines.includes(line)) assert.equal(got[i], '[]', `${line} 应当合规`);
    else assert.notEqual(got[i], '[]', `${line} 应当被拒`);
  });
});

test('mac-stubs 构建期桩：无外部依赖、覆盖 claude-browser.mjs 对 member-box.mjs 的全部导入且 stage-mac.sh 优先拷贝', async () => {
  assert.ok(STUBS.includes('runtime/member-box.mjs'));
  for (const rel of STUBS) {
    const stubPath = path.join(STUB_ROOT, ...rel.split('/'));
    assert.ok(fs.existsSync(stubPath), `缺少桩文件：${rel}`);
    const { specs, dynamic } = scanImports(fs.readFileSync(stubPath, 'utf8'));
    assert.deepEqual(specs, [], `桩文件不应有外部 import：${rel}`);
    assert.deepEqual(dynamic, [], `桩文件不应有动态 import：${rel}`);
  }
  const cbSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'runtime', 'claude-browser.mjs'), 'utf8');
  const m = cbSrc.match(/import\s+\{([^}]+)\}\s+from\s+['"]\.\/member-box\.mjs['"]/);
  assert.ok(m, 'claude-browser.mjs 未找到 member-box.mjs 具名导入');
  const names = m[1].split(',').map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean);
  const stubMod = await import(pathToFileURL(path.join(STUB_ROOT, 'runtime', 'member-box.mjs')).href);
  for (const n of names) assert.equal(typeof stubMod[n], 'function', `member-box 桩缺少导出函数：${n}`);
  assert.equal(stubMod.boxed(''), '');
  assert.equal(await stubMod.readyBox('x'), null);
  assert.equal(stubMod.inboundPort(null, 'browser'), 0);
  assert.throws(() => stubMod.memberSpawn('x', 'cmd', []), /unavailable/);
  assert.doesNotThrow(() => stubMod.releaseInbound(null, 'browser'));

  const stageText = fs.readFileSync(STAGE_SH, 'utf8');
  assert.match(stageText, /mac-stubs\/\$rel/);
});
