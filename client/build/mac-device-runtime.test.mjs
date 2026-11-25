// mac-device-runtime.mjs 的测试：提交的清单必须等于现算的闭包——服务端源码的 import 变了、清单忘了更新，这里就红。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { computeClosure, scanImports, stripComments, parseManifest, formatManifest, MANIFEST_PATH, ENTRIES, REPO_ROOT } from './mac-device-runtime.mjs';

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
