'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

test('pack-asar 产出符合 Chromium Pickle 规范的归档包，自动排除单测/C源码并解包 .node 与看门狗脚本', async () => {
  const { packAsar, readAsarHeader } = await import('../build/pack-asar.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-asar-test-'));
  try {
    const src = path.join(tmp, 'desktop');
    fs.mkdirSync(path.join(src, 'native'), { recursive: true });
    fs.mkdirSync(path.join(src, 'visuals', 'client'), { recursive: true });

    fs.writeFileSync(path.join(src, 'package.json'), '{"name":"bridge-desktop","main":"main.cjs"}');
    fs.writeFileSync(path.join(src, 'main.cjs'), 'module.exports = { answer: 42 };');
    fs.writeFileSync(path.join(src, 'foo.test.cjs'), 'should be excluded');
    fs.writeFileSync(path.join(src, 'main.cjs.bak-2026'), 'should be excluded');
    fs.writeFileSync(path.join(src, 'native', 'win32_native.c'), 'should be excluded');
    fs.writeFileSync(path.join(src, 'win32-native.node'), Buffer.from([0x4d, 0x5a, 0x90, 0x00]));
    fs.writeFileSync(path.join(src, 'process-tree-watchdog.cjs'), 'console.log("watchdog");');
    fs.writeFileSync(path.join(src, 'visuals', 'client', 'overlay.css'), 'body{margin:0}');

    const outAsar = path.join(tmp, 'out', 'app.asar');
    const res = packAsar({ srcDir: src, outFile: outAsar });
    assert.equal(res.packedCount, 2);
    assert.equal(res.unpackedCount, 3);
    assert.ok(fs.existsSync(outAsar));
    assert.ok(fs.existsSync(path.join(`${outAsar}.unpacked`, 'win32-native.node')));
    assert.ok(fs.existsSync(path.join(`${outAsar}.unpacked`, 'process-tree-watchdog.cjs')));
    assert.ok(fs.existsSync(path.join(`${outAsar}.unpacked`, 'visuals', 'client', 'overlay.css')));

    const { header, baseOffset, raw } = readAsarHeader(outAsar);
    assert.ok(!header.files['foo.test.cjs']);
    assert.ok(!header.files['main.cjs.bak-2026']);
    assert.ok(!header.files.native);
    assert.equal(header.files['win32-native.node'].unpacked, true);
    assert.equal(header.files['process-tree-watchdog.cjs'].unpacked, true);
    assert.equal(header.files.visuals.files.client.files['overlay.css'].unpacked, true);

    const mainMeta = header.files['main.cjs'];
    const mainSlice = raw.subarray(baseOffset + Number(mainMeta.offset), baseOffset + Number(mainMeta.offset) + mainMeta.size);
    assert.equal(mainSlice.toString('utf8'), 'module.exports = { answer: 42 };');

    // 若本机已安装 Electron 运行时，实测 Electron 原生 C++ asar::Archive 直读与 require
    const exe = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'bridge-client', 'desktop', 'bridge-client.exe');
    if (fs.existsSync(exe)) {
      const r = cp.spawnSync(exe, [
        '-e',
        `const m = require(${JSON.stringify(path.join(outAsar, 'main.cjs'))});`
        + `const css = require('fs').readFileSync(${JSON.stringify(path.join(outAsar, 'visuals/client/overlay.css'))}, 'utf8');`
        + `console.log(m.answer + ':' + css);`,
      ], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        encoding: 'utf8',
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trim(), '42:body{margin:0}');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
