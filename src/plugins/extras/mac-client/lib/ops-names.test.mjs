// 不 mock：插件代码里用到的每个 ctx.ops.call 操作名，都要能过真实核心 src/plugins/ops-call.mjs 的名字校验（NAME_RE，要求带点）。
// 以前插件调 ctx.ops.call('whoami')：单测里 ctx.ops 是假的所以一直绿，真实核心上恒抛 bad_args。
// NAME_RE 没有导出，所以直接调真实的 pluginOpsCall：名字不合规抛的是 code === 'bad_args'（先于任何查表），合规的名字要么调通要么是 not_found / forbidden 之类别的码。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'mac-client-ops-names-'));
process.env.BRIDGE_DATA_ROOT = tmp;
const { pluginOpsCall } = await import('../../../ops-call.mjs');

const LIB = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.dirname(LIB);

// 插件的产品代码（不含测试）：index.mjs 与 lib/*.mjs
const sources = [path.join(PLUGIN, 'index.mjs'), ...readdirSync(LIB).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs')).map((f) => path.join(LIB, f))];

// 去掉注释再找：注释里讲 whoami 的历史不算调用
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

const CALL_RE = /\bops\??\.call\s*\(/g;
const LITERAL_RE = /\bops\??\.call\s*\(\s*(['"`])([^'"`$]*)\1/g;

const code = (e) => (e && e.code) || 'ok';
const callName = async (name) => {
  try { await pluginOpsCall('mac-client', name, {}); return 'ok'; } catch (e) { return code(e); }
};

test('对照组：真实的 pluginOpsCall 对不带点的名字（whoami）抛 bad_args，带点的名字不会', async () => {
  assert.equal(await callName('whoami'), 'bad_args');
  assert.equal(await callName('overview'), 'bad_args');
  assert.notEqual(await callName('devices.list'), 'bad_args');
});

test('插件代码里每一处 ctx.ops.call 都是字面操作名，并且都过真实核心的名字校验', async () => {
  const names = new Set();
  let calls = 0;
  for (const f of sources) {
    const text = strip(readFileSync(f, 'utf8'));
    calls += (text.match(CALL_RE) || []).length;
    for (const m of text.matchAll(LITERAL_RE)) names.add(m[2]);
  }
  assert.ok(calls > 0, '至少有几处 ops.call（devices.list / projects.list）');
  assert.equal(names.size > 0, true);
  // 动态拼名字的调用扫描不出来，所以要求全部是字面量（数量对得上）
  const literalCount = sources.reduce((n, f) => n + [...strip(readFileSync(f, 'utf8')).matchAll(LITERAL_RE)].length, 0);
  assert.equal(literalCount, calls, '每处 ops.call 的第一个参数都是字面操作名');
  for (const name of names) assert.notEqual(await callName(name), 'bad_args', `操作名「${name}」过不了核心的名字校验`);
  assert.deepEqual([...names].filter((n) => !n.includes('.')), []);
});

test('产品代码里没有 whoami 操作调用（grep：ops.call(\'whoami\'）', () => {
  for (const f of sources) assert.doesNotMatch(strip(readFileSync(f, 'utf8')), /ops\??\.call\s*\(\s*['"`]whoami/, path.basename(f));
});

test.after(() => { rmSync(tmp, { recursive: true, force: true }); });
