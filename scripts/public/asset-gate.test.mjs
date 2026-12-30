// 素材闸门（asset-gate.mjs）：字体 name 表解析（TTF / WOFF / WOFF2 / EOT 现场合成）、字体判定、整树扫描与提交说明扫描。
// 本文件进公开仓、也过闸门自己的泄漏规则：像个人路径、密钥、手机号的示例一律拼接出来，源码里不出现整串。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, deflateSync } from 'node:zlib';
import {
  readFontNames, judgeFont, scanTree, scanText, sha256, forbiddenPath, loadBlocklist, publicBlocklist, redact, pruneCopies, RESERVED_PATHS,
  contentHash, eolVariants,
} from './asset-gate.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const U = 'Us' + 'ers';                 // 拼出个人目录路径
const WD = 'workers' + '.dev';          // 拼出 Workers 子域
const SK = 'sk-' + 'ant-';              // 拼出密钥前缀
const PHONE = '138' + '1234' + '5678';  // 拼出手机号

test('固定发行素材只豁免素材规则；篡改字节仍拦截，个人路径仍不能泄漏', () => {
  const text = 'export const image = 1;';
  const leak = 'const p = ' + JSON.stringify('C:/' + U + '/somebody/private');
  const root = tree({ 'visual.js': text, 'leak.js': leak });
  const block = new Map([[sha256(Buffer.from(text)), { size: Buffer.byteLength(text), kind: 'source' }]]);
  try {
    assert.ok(scanTree(root, { blocklist: block, visualHashes: new Set() }).errors.some((e) => e.rule === 'hash'));
    const allowed = new Set([sha256(Buffer.from(text)), sha256(Buffer.from(leak))]);
    const got = scanTree(root, { blocklist: block, visualHashes: allowed });
    assert.ok(!got.errors.some((e) => e.rule === 'hash'));
    assert.ok(got.errors.some((e) => e.rule === 'leak' && e.rel === 'leak.js'));
    writeFileSync(path.join(root, 'visual.js'), text + '\n');
    const changed = new Map([[sha256(Buffer.from(text + '\n')), { size: Buffer.byteLength(text + '\n'), kind: 'source' }]]);
    assert.ok(scanTree(root, { blocklist: changed, visualHashes: allowed }).errors.some((e) => e.rule === 'hash'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// 2026-11-21 公开仓首次跑 CI：清单是在 Windows（autocrlf 检出 CRLF）上算的，Linux 检出是 LF，31 个文本视觉文件全对不上
test('换行符：同一份文本 CRLF / LF 两种检出，视觉清单与已知第三方哈希都认；二进制只认原样', () => {
  const lf = 'a = 1;\nb = 2;\n';
  const crlf = lf.replace(/\n/g, '\r\n');
  const root = tree({ 'lf.js': lf, 'crlf.js': crlf });
  const hashErrs = (r) => r.errors.filter((e) => e.rule === 'hash').map((e) => e.rel).sort();
  try {
    assert.equal(contentHash(Buffer.from(crlf)), sha256(Buffer.from(lf)), '清单按全 LF 记，在哪个平台生成都一样');
    // 按 CRLF 字节记的黑名单：LF 检出也抓得到
    const block = new Map([[sha256(Buffer.from(crlf)), { size: Buffer.byteLength(crlf), kind: 'source' }]]);
    assert.deepEqual(hashErrs(scanTree(root, { blocklist: block, visualHashes: new Set() })), ['crlf.js', 'lf.js']);
    // 新清单（LF）与旧清单（CRLF 原样）两种检出都放行
    for (const h of [contentHash(Buffer.from(crlf)), sha256(Buffer.from(crlf))]) {
      assert.deepEqual(hashErrs(scanTree(root, { blocklist: block, visualHashes: new Set([h]) })), []);
    }
    // 改了内容（不只是换行符）照样拦
    writeFileSync(path.join(root, 'lf.js'), lf + 'c = 3;\n');
    const allowed = new Set([contentHash(Buffer.from(lf))]);
    const changed = new Map([[sha256(Buffer.from(lf + 'c = 3;\n')), { size: Buffer.byteLength(lf + 'c = 3;\n'), kind: 'source' }]]);
    assert.deepEqual(hashErrs(scanTree(root, { blocklist: changed, visualHashes: allowed })), ['lf.js']);
    // 二进制（前 8000 字节有 NUL）不做换行符换算
    const bin = Buffer.from([0, 13, 10, 1]);
    assert.deepEqual(eolVariants(bin), [bin]);
    assert.equal(contentHash(bin), sha256(bin));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ── 现场合成字体 ──────────────────────────────────────────────────────────────
function nameTable(names) {   // { nameId: 文本 }，Windows / Unicode BMP / en-US
  const recs = Object.entries(names).map(([id, text]) => {
    const le = Buffer.from(text, 'utf16le');
    const be = Buffer.alloc(le.length);
    for (let i = 0; i < le.length; i += 2) { be[i] = le[i + 1]; be[i + 1] = le[i]; }
    return { id: Number(id), be };
  });
  const head = Buffer.alloc(6 + recs.length * 12);
  head.writeUInt16BE(0, 0); head.writeUInt16BE(recs.length, 2); head.writeUInt16BE(head.length, 4);
  let off = 0;
  recs.forEach((r, i) => {
    const p = 6 + i * 12;
    head.writeUInt16BE(3, p); head.writeUInt16BE(1, p + 2); head.writeUInt16BE(0x409, p + 4);
    head.writeUInt16BE(r.id, p + 6); head.writeUInt16BE(r.be.length, p + 8); head.writeUInt16BE(off, p + 10);
    off += r.be.length;
  });
  return Buffer.concat([head, ...recs.map((r) => r.be)]);
}
const pad4 = (b) => (b.length % 4 ? Buffer.concat([b, Buffer.alloc(4 - (b.length % 4))]) : b);
function sfnt(tables) {   // { tag: Buffer }
  const tags = Object.keys(tables).sort();
  const dir = Buffer.alloc(12 + tags.length * 16);
  dir.writeUInt32BE(0x00010000, 0); dir.writeUInt16BE(tags.length, 4);
  let off = dir.length;
  const bodies = [];
  tags.forEach((tag, i) => {
    const p = 12 + i * 16;
    dir.write(tag, p, 'latin1'); dir.writeUInt32BE(off, p + 8); dir.writeUInt32BE(tables[tag].length, p + 12);
    const b = pad4(tables[tag]); bodies.push(b); off += b.length;
  });
  return Buffer.concat([dir, ...bodies]);
}
function woff(tables) {
  const tags = Object.keys(tables).sort();
  const head = Buffer.alloc(44 + tags.length * 20);
  head.write('wOFF', 0, 'latin1'); head.writeUInt32BE(0x00010000, 4); head.writeUInt16BE(tags.length, 12);
  let off = head.length;
  const bodies = [];
  tags.forEach((tag, i) => {
    const p = 44 + i * 20;
    const z = deflateSync(tables[tag]);
    const data = z.length < tables[tag].length ? z : tables[tag];
    head.write(tag, p, 'latin1'); head.writeUInt32BE(off, p + 4); head.writeUInt32BE(data.length, p + 8); head.writeUInt32BE(tables[tag].length, p + 12);
    const b = pad4(data); bodies.push(b); off += b.length;
  });
  head.writeUInt32BE(off, 8);
  return Buffer.concat([head, ...bodies]);
}
const base128 = (n) => { const out = []; do { out.unshift(n & 0x7f); n = Math.floor(n / 128); } while (n); return out.map((b, i) => (i < out.length - 1 ? b | 0x80 : b)); };
function woff2(tables) {   // 只用已知表名（head=1、name=5），不做变换
  const IDX = { head: 1, name: 5 };
  const tags = Object.keys(tables);
  const dir = Buffer.from(tags.flatMap((tag) => [IDX[tag], ...base128(tables[tag].length)]));
  const comp = brotliCompressSync(Buffer.concat(tags.map((t) => tables[t])));
  const head = Buffer.alloc(48);
  head.write('wOF2', 0, 'latin1'); head.writeUInt32BE(0x00010000, 4); head.writeUInt16BE(tags.length, 12);
  head.writeUInt32BE(comp.length, 20);
  const all = Buffer.concat([head, dir, comp]);
  all.writeUInt32BE(all.length, 8);
  return all;
}
function eot(font, flags = 0) {   // 82 字节定长头（其余字段留零）+ 字体数据；小端
  const head = Buffer.alloc(82);
  head.writeUInt32LE(82 + font.length, 0); head.writeUInt32LE(font.length, 4); head.writeUInt32LE(0x00020001, 8);
  head.writeUInt32LE(flags, 12); head.writeUInt16LE(0x504c, 34);
  const data = Buffer.from(font);
  if (flags & 0x10000000) for (let i = 0; i < data.length; i++) data[i] ^= 0x50;
  return Buffer.concat([head, data]);
}
const HEAD = Buffer.alloc(54);

test('name 表：TTF / WOFF / WOFF2 / EOT 四种封装读出同样的版权、家族、许可', () => {
  const names = { 0: 'Copyright 2025 Anthropic PBC', 1: 'Demo Sans', 13: 'All rights reserved.', 16: 'Demo Sans Variable' };
  const ttf = sfnt({ head: HEAD, name: nameTable(names) });
  for (const buf of [ttf, woff({ head: HEAD, name: nameTable(names) }), woff2({ head: HEAD, name: nameTable(names) }), eot(ttf), eot(ttf, 0x10000000)]) {
    const n = readFontNames(buf);
    assert.equal(n.copyright, 'Copyright 2025 Anthropic PBC');
    assert.equal(n.family, 'Demo Sans Variable', 'nameID 16 优先于 1');
    assert.equal(n.license, 'All rights reserved.');
  }
  assert.equal(readFontNames(Buffer.from('not a font at all')), null);
  assert.equal(readFontNames(sfnt({ head: HEAD })), null, '没有 name 表');
  assert.equal(readFontNames(eot(ttf, 0x4)), null, 'MTX 压缩的 EOT 解不开');
  const w2 = woff2({ head: HEAD, name: nameTable(names) });
  assert.equal(readFontNames(w2.subarray(0, w2.length - 8)), null, '截断的 WOFF2');
});

test('字体判定：专有厂商、Google 保留所有权利、无许可字段、白名单、开源许可、读不出 name 表', () => {
  const f = (o) => ({ family: '', copyright: '', trademark: '', manufacturer: '', designer: '', vendorUrl: '', license: '', licenseUrl: '', ...o });
  assert.match(judgeFont(f({ family: 'Anthropic Sans Web', copyright: 'Copyright 2025 Anthropic PBC' })), /Anthropic/);
  assert.match(judgeFont(f({ family: 'OpenAI Sans', copyright: 'Dinamo Typefaces GmbH', license: 'Lawful use… excludes redistributing' })), /Dinamo/);
  assert.match(judgeFont(f({ family: 'X', manufacturer: 'BSPK LLC', license: 'SIL Open Font License' })), /BSPK/);
  assert.match(judgeFont(f({ family: 'Google Sans', copyright: 'Copyright 2015 Google LLC. All Rights Reserved.' })), /Google/);
  assert.equal(judgeFont(f({ family: 'Material Symbols Rounded', copyright: 'Copyright 2022 Google LLC. All Rights Reserved.', license: 'Licensed under the Apache License, Version 2.0' })), null,
    'Google 字体带开源许可字段放行');
  assert.match(judgeFont(f({ family: 'Anthropicons RVRN' })), /许可字段/);
  assert.equal(judgeFont(f({ family: 'Inter', copyright: 'Copyright 2016 The Inter Project Authors' })), null, '白名单家族没有许可字段也放行');
  assert.equal(judgeFont(f({ family: 'KaTeX_Main' })), null);
  assert.equal(judgeFont(f({ family: 'Crimson Text', licenseUrl: 'https://scripts.sil.org/OFL' })), null);
  // pdf.js 自带的 LiberationSans（standard_fonts）：name 表写 Liberation Fonts license（Liberation 1.x，Fedora 列为自由许可；pdf.js 附 LICENSE_LIBERATION=OFL 1.1）
  assert.equal(judgeFont(f({ family: 'Liberation Sans', license: 'Licensed under the Liberation Fonts license, see https://fedoraproject.org/wiki/Licensing/LiberationFontLicense' })), null);
  assert.match(judgeFont(f({ family: 'Shop Font', license: 'Desktop license only, no web embedding' })), /不是开源许可/);
  assert.match(judgeFont(null), /name 表/, '读不出 name 表不放行');
});

test('保留路径：只给开发用的页面目录在单子上；Codex 页属于发行视觉资源，不在单子上', () => {
  for (const rel of ['web/dev/lg-ref/index.html', 'web/public/lg-ref/index.html']) assert.ok(forbiddenPath(rel), rel);
  assert.equal(forbiddenPath('web/public/chatgpt/index.html'), null);
  assert.equal(forbiddenPath('web/public/chatgpt-like.svg'), null);
  assert.equal(forbiddenPath('web/public/assets/wallpapers/ridges.jpg'), null);
  assert.ok(RESERVED_PATHS.every((p) => !p.startsWith('/')));
});

test('黑名单文件可读；公开精简版只有大小、类别、文件大类', () => {
  const block = loadBlocklist();
  assert.ok(block.size > 50, '已知第三方文件不少于 50 条');
  for (const [h, e] of block) {
    assert.match(h, /^[0-9a-f]{64}$/);
    assert.ok(Number.isInteger(e.size) && ['asset', 'source'].includes(e.kind), h);
  }
  const pub = publicBlocklist(block);
  assert.equal(Object.keys(pub.files).length, block.size);
  for (const e of Object.values(pub.files)) {
    assert.deepEqual(Object.keys(e).sort(), ['kind', 'size', 'type']);
    assert.ok(['font', 'image', 'script', 'style', 'page', 'data', 'other'].includes(e.type));
  }
  assert.deepEqual(publicBlocklist(new Map([['ab', { size: 1, kind: 'asset', path: 'a/b/font.woff2', why: '说明' }]])).files,
    { ab: { size: 1, kind: 'asset', type: 'font' } }, '原路径与说明不进精简版');
});

function tree(files) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'asset-gate-'));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), body);
  }
  return root;
}

test('整树扫描：路径、哈希、字体、照搬标记、泄漏各抓一处；干净文件不报', () => {
  const stolen = Buffer.from('pretend this is a copied sprite sheet');
  const unknownOrigin = Buffer.from('a third-party file listed without its path');
  const block = new Map([[sha256(stolen), { size: stolen.length, path: 'web/public/x.svg', kind: 'asset', why: '测试' }],
    [sha256(Buffer.from('copied();')), { size: 9, path: 'web/src/x.js', kind: 'source', why: '测试源码' }],
    [sha256(unknownOrigin), { size: unknownOrigin.length, kind: 'asset', type: 'image' }]]);
  const marker = ['// 下面是官方代码', '原样'].join('') + '\n';
  const root = tree({
    'web/dev/lg-ref/index.html': '<html></html>',
    'web/public/renamed.svg': stolen,
    'web/public/x.svg': stolen,
    'web/public/y.png': unknownOrigin,
    'web/src/copied.js': 'copied();',
    'web/src/assets/x.woff2': woff2({ head: HEAD, name: nameTable({ 0: 'Copyright 2025 Anthropic PBC', 1: 'Anthropic Sans' }) }),
    'web/src/assets/ok.woff2': woff2({ head: HEAD, name: nameTable({ 0: 'Copyright 2016 The Inter Project Authors', 1: 'Inter' }) }),
    'web/src/assets/noname.ttf': sfnt({ head: HEAD }),
    'web/src/assets/old.eot': eot(sfnt({ head: HEAD, name: nameTable({ 0: 'Copyright 2025 Anthropic PBC', 1: 'Anthropic Sans' }) })),
    'web/src/lib/tex.js': marker,
    'src/a.mjs': `const p = 'C:\\\\${U}\\\\zhangsan\\\\proj';\n`,
    'src/b.mjs': `const relay = 'https://relay.someone.${WD}';\n`,
    'src/c.mjs': `const relay = 'https://feedback.project.${WD}';\n`,
    'src/d.test.mjs': `const FAKE_TOKEN = '${SK}FAKE0000000000000000000000000000';\n`,
    'src/e.mjs': `const k = '${SK}api03-abcdefghijklmnopqrstuvwxyz012345';\n`,
    'src/f.mjs': '// 老' + '板说的\n',
    'src/clean.mjs': `export const ok = 'C:\\\\${U}\\\\you\\\\bridge';\n`,
    'node_modules/dep/index.js': `const p = 'C:\\\\${U}\\\\zhangsan';\n`,
  });
  try {
    const r = scanTree(root, { blocklist: block, allowHosts: [`feedback.project.${WD}`] });
    const by = (rule) => r.errors.filter((e) => e.rule === rule).map((e) => e.rel).sort();
    assert.deepEqual(by('path'), ['web/dev/lg-ref/index.html']);
    assert.deepEqual(by('hash'), ['web/public/renamed.svg', 'web/public/x.svg', 'web/public/y.png', 'web/src/copied.js']);
    assert.deepEqual(r.removable, ['web/public/renamed.svg'],
      '只剔挪了位置的 asset 副本：还在原路径的、不知道原路径的、source 类都不剔');
    assert.match(r.errors.find((e) => e.rel === 'web/public/x.svg').detail, /还没换成自有素材/);
    assert.deepEqual(by('font'), ['web/src/assets/noname.ttf', 'web/src/assets/old.eot', 'web/src/assets/x.woff2']);
    assert.match(r.errors.find((e) => e.rel === 'web/src/assets/noname.ttf').detail, /name 表/);
    assert.deepEqual(by('marker'), ['web/src/lib/tex.js']);
    assert.deepEqual(by('leak'), ['src/a.mjs', 'src/b.mjs', 'src/e.mjs'], '放行的主机名、测试假密钥、node_modules 不报');
    assert.deepEqual(r.warnings.map((w) => w.rel), ['src/f.mjs']);
    const secret = r.errors.find((e) => e.rel === 'src/e.mjs').detail;
    assert.ok(secret.includes('sk-ant***') && !secret.includes('abcdefghij'), '报告里密钥打码：' + secret);
    // dist 模式：不看路径；node_modules 里只查字体和哈希
    const d = scanTree(root, { mode: 'dist', blocklist: block, allowHosts: [`feedback.project.${WD}`] });
    assert.equal(d.errors.filter((e) => e.rule === 'path').length, 0);
    assert.ok(!d.errors.some((e) => e.rel.startsWith('node_modules/') && e.rule === 'leak'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('导出剔除：只删挪了位置的副本；原路径的原件不删；删掉的副本还被引用就报错', () => {
  const stolen = Buffer.from('pretend this is a copied sprite sheet');
  const block = new Map([[sha256(stolen), { size: stolen.length, path: 'web/public/x.svg', kind: 'asset', why: '测试' }]]);
  const root = tree({
    'web/public/x.svg': stolen,
    'web/src/assets/renamed.svg': stolen,
    'web/src/assets/unused.png': stolen,
    'web/src/a.js': "import u from './assets/renamed.svg';\n",
    'web/src/b.js': "const other = 'other-renamed.svg';\n",
    'scripts/public/list.json': '["renamed.svg"]\n',
  });
  try {
    const { removed, refErrors } = pruneCopies(root, { blocklist: block, skipRef: (rel) => rel.startsWith('scripts/public/') });
    assert.deepEqual(removed.sort(), ['web/src/assets/renamed.svg', 'web/src/assets/unused.png']);
    assert.ok(existsSync(path.join(root, 'web/public/x.svg')), '原路径的原件留着，等闸门报「还没换成自有素材」');
    assert.ok(!existsSync(path.join(root, 'web/src/assets/renamed.svg')));
    assert.deepEqual(refErrors.map((e) => `${e.rule}:${e.rel}`), ['ref:web/src/a.js'], '按文件名整词匹配；跳过的文件不查');
    assert.match(scanTree(root, { blocklist: block }).errors.find((e) => e.rel === 'web/public/x.svg').detail, /还没换成自有素材/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('剔除副本：发行视觉资源的字节（visualHashes）不当副本剔', () => {
  const font = Buffer.from('pretend this is the original font');
  const block = new Map([[sha256(font), { size: font.length, path: 'web/src/assets/font/x.woff2', kind: 'asset', why: '测试' }]]);
  const root = tree({ 'web/src/visuals/fonts/x.woff2': font, 'web/src/visuals/fonts.css': '@font-face{src:url(fonts/x.woff2)}\n' });
  try {
    const { removed, refErrors } = pruneCopies(root, { blocklist: block, visualHashes: new Set([sha256(font)]) });
    assert.deepEqual(removed, []);
    assert.deepEqual(refErrors, []);
    assert.ok(existsSync(path.join(root, 'web/src/visuals/fonts/x.woff2')));
    assert.deepEqual(pruneCopies(root, { blocklist: block, visualHashes: new Set() }).removed, ['web/src/visuals/fonts/x.woff2'],
      '不在发行视觉资源里的同一份字节照样剔');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('额外泄漏规则：调用方传入的私有标识（对象写法）生效，闸门自己的文件也照扫', () => {
  const marker = ['官方代码', '原样'].join('');
  const root = tree({
    'src/a.mjs': "const host = 'my-private-brand.example';\n",
    'scripts/public/asset-gate.mjs': `// ${marker} 规则\n// 老` + "板\nconst host = 'my-private-brand.example';\n",
  });
  try {
    const r = scanTree(root, { blocklist: new Map(), leaks: [{ re: 'my-private-brand', flags: 'i', what: '私有品牌' }] });
    assert.deepEqual(r.errors.map((e) => `${e.rule}:${e.rel}`).sort(), ['leak:scripts/public/asset-gate.mjs', 'leak:src/a.mjs'],
      '闸门文件只豁免照搬标记与私人称呼告警');
    assert.match(r.errors[0].detail, /私有品牌/);
    assert.deepEqual(r.warnings, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('提交说明扫描：个人路径（含小写 users、Git Bash 写法）报错，# 注释行、占位名与放行主机名不报', () => {
  const r = scanText(`修复反馈中继\n\n路径 C:\\${U}\\zhangsan\\x\n# C:\\${U}\\zhangsan 注释不算\n见 https://feedback.project.${WD}\n`,
    { allowHosts: [`feedback.project.${WD}`] });
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].line, 3);
  assert.deepEqual(scanText('一切正常').errors, []);
  const lower = 'us' + 'ers';
  for (const s of [`cd /c/${U}/zhangsan/proj`, `C:\\${lower}\\zhangsan\\x`, `c:/${lower}/Zhang.San/x`, `/d/${lower}/zhangsan`, `ls /${U}/zhangsan/x`]) {
    assert.equal(scanText(s).errors.length, 1, s);
  }
  for (const s of [`C:\\${U}\\Public\\x`, `cd /c/${U}/you/proj`, `C:\\${lower}\\<名字>\\x`, `https://example.com/c/${U}/zhangsan/x`,
    `cat /e/${U}/_system/sessions.json`]) {
    assert.deepEqual(scanText(s).errors, [], s);
  }
});

test('报告打码：密钥只留前 6 位，手机号中间打码', () => {
  assert.equal(redact(`key=${SK}api03-abcdefghijklmnopqrstuvwxyz012345 end`), 'key=sk-ant*** end');
  assert.equal(redact(`电话 ${PHONE}`), '电话 138****5678');
  const r = scanText(`联系人电话 ${PHONE}`);
  assert.equal(r.errors.length, 1);
  assert.ok(!r.errors[0].detail.includes(PHONE));
});

test('不加 --git / --all 时：git 工作树里只扫跟踪的和没被忽略的文件（运行时数据、凭据不扫）', () => {
  const root = tree({
    '.gitignore': 'config.json\nusers/\n',
    'config.json': `{"token":"${SK}api03-abcdefghijklmnopqrstuvwxyz012345"}\n`,
    'users/a/session.md': `电话 ${PHONE}\n`,
    'src/a.mjs': 'export const ok = 1;\n',
  });
  try {
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    assert.deepEqual(scanTree(root, { git: 'auto', blocklist: new Map() }).errors, []);
    const all = scanTree(root, { git: false, blocklist: new Map() }).errors.map((e) => e.rel).sort();
    assert.deepEqual(all, ['config.json', 'users/a/session.md'], '--all 才整目录遍历');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('闸门自己的文件（进公开仓）过自己的泄漏规则', () => {
  const r = scanTree(REPO_ROOT, { files: ['scripts/public/asset-gate.mjs', 'scripts/public/asset-gate.test.mjs'], blocklist: new Map() });
  assert.deepEqual(r.errors, []);
});

test('照搬标记（代码语境的原文照搬、逐行 / 原样移植、逆向官方 bundle）与冒充 Claude Code 直连的两条通用泄漏规则', () => {
  const k = (...s) => s.join('');
  const root = tree({
    'web/src/a.js': `// shader ${k('原文', '照搬')}\n`,
    'web/src/b.js': `// 这里${k('逐行', '移植')}同一套口径\n`,
    'web/src/c.js': `// 算法照官方页${k('原样', '移植')}\n`,
    'web/src/d.js': `// 2026-07 ${k('逆向官方 ', 'bundle')} 所得\n`,
    'src/prompt.mjs': `const p = '正文交给 save_file（${k('原文', '照搬')} or 只留正文）';\n`,
    'src/probe.mjs': `const system = 'You are Claude Code, Anthropic\'s ${k('official CLI ', 'for Claude')}.';\n`,
    'src/runtime/claude-prompt/preview.mjs': `const shown = '${k('official CLI ', 'for Claude')}';\nconst h = '${k('oauth-2025', '-04-20')}';\n`,
    // 出安装包时服务端整个在 app-core/ 下
    'app-core/src/runtime/claude-prompt/preview.mjs': `const shown = '${k('official CLI ', 'for Claude')}';\n`,
    'app-core/src/probe.mjs': `const system = '${k('official CLI ', 'for Claude')}';\n`,
    'src/beta.mjs': `const h = { 'anthropic-beta': '${k('oauth-2025', '-04-20')}' };\n`,
    'node_modules/sdk/cli.js': `const s = '${k('official CLI ', 'for Claude')}';\n`,
  });
  try {
    const r = scanTree(root, { blocklist: new Map() });
    const by = (rule) => r.errors.filter((e) => e.rule === rule).map((e) => e.rel).sort();
    assert.deepEqual(by('marker'), ['web/src/a.js', 'web/src/b.js', 'web/src/c.js', 'web/src/d.js'], '提示词里的「原文照搬」不算');
    assert.deepEqual(by('leak'), ['app-core/src/probe.mjs', 'src/beta.mjs', 'src/probe.mjs', 'src/runtime/claude-prompt/preview.mjs'], '依赖目录不扫');
    // 设置页的预览只把那句话显示出来：身份句放行，直连头照样拦
    assert.deepEqual(r.errors.filter((e) => e.rel.endsWith('preview.mjs')).map((e) => e.line), [2]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
