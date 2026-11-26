import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { safeName, isInside, scanPackages, latestRelease, findPackage, parseRange, sha256Of, sendPackage, dispositionOf } from './packages.mjs';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'mac-pkg-'));

function httpReq(url, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: { Connection: 'close', ...headers }, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          headers: { get: (k) => { const v = res.headers[String(k).toLowerCase()]; return Array.isArray(v) ? v.join(', ') : (v ?? null); } },
          text: () => Promise.resolve(buf.toString('utf8')),
          arrayBuffer: () => Promise.resolve(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('safeName：只收一个 zip / dmg 文件名，挡住穿越与分隔符', () => {
  assert.equal(safeName('Bridge-2026.11.25.1430-mac.zip'), 'Bridge-2026.11.25.1430-mac.zip');
  assert.equal(safeName('Bridge 中文.dmg'), 'Bridge 中文.dmg');
  for (const bad of ['../Bridge.zip', '..\\Bridge.zip', 'a/b.zip', 'a\\b.zip', '..', '.', '.hidden.zip', 'C:Bridge.zip',
    'Bridge.zip\0.txt', 'Bridge.exe', 'Bridge.zip.json', '', 'x'.repeat(201) + '.zip', null, undefined, 1, 'a..zip']) {
    assert.equal(safeName(bad), null, JSON.stringify(bad));
  }
});

test('isInside：子路径算，自己、兄弟、上级都不算', () => {
  const dir = path.resolve('/srv/pkgs');
  assert.equal(isInside(dir, path.join(dir, 'a.zip')), true);
  assert.equal(isInside(dir, dir), false);
  assert.equal(isInside(dir, path.resolve('/srv/pkgs2/a.zip')), false);
  assert.equal(isInside(dir, path.resolve('/srv/a.zip')), false);
});

test('scanPackages / latestRelease / findPackage', async () => {
  const dir = tmp();
  try {
    writeFileSync(path.join(dir, 'Bridge-2026.11.20.0900-mac.zip'), 'old');
    writeFileSync(path.join(dir, 'Bridge-2026.11.25.1430-mac.zip'), 'new zip');
    writeFileSync(path.join(dir, 'Bridge-2026.11.25.1430-mac.dmg'), 'new dmg');
    writeFileSync(path.join(dir, 'Bridge-mac.zip'), 'no version');
    writeFileSync(path.join(dir, 'Bridge-latest.zip'), 'sidecar');
    writeFileSync(path.join(dir, 'Bridge-latest.zip.json'), JSON.stringify({ version: '2026.11.10.0800', notes: '修了几个问题' }));
    writeFileSync(path.join(dir, 'readme.txt'), 'x');
    writeFileSync(path.join(dir, '.Bridge-9.9.zip'), 'hidden');
    mkdirSync(path.join(dir, 'Bridge-9.9.9.zip'));   // 目录不算包
    const { packages, problems } = await scanPackages(dir);
    assert.deepEqual(packages.map((p) => p.name).sort(), ['Bridge-2026.11.20.0900-mac.zip', 'Bridge-2026.11.25.1430-mac.dmg', 'Bridge-2026.11.25.1430-mac.zip', 'Bridge-latest.zip']);
    assert.equal(packages.find((p) => p.name === 'Bridge-latest.zip').version, '2026.11.10.0800');
    assert.equal(problems.length, 1);
    assert.match(problems[0], /Bridge-mac\.zip/);

    const rel = latestRelease(packages);
    assert.equal(rel.version, '2026.11.25.1430');
    assert.deepEqual(rel.files.map((f) => f.kind), ['zip', 'dmg']);

    assert.equal(findPackage(packages, 'Bridge-latest.zip').size, 7);
    assert.equal(findPackage(packages, '../Bridge-latest.zip'), null);
    assert.equal(findPackage(packages, 'readme.txt'), null);
    assert.equal(findPackage(packages, 'Bridge-9.9.9.zip'), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('scanPackages：目录不存在 = 还没放包，不算错；latestRelease 空列表回 null', async () => {
  const r = await scanPackages(path.join(tmpdir(), 'mac-pkg-missing-' + Date.now()));
  assert.deepEqual(r, { packages: [], problems: [] });
  assert.equal(latestRelease([]), null);
});

test('scanPackages：符号链接不列（能建链接的系统上才测）', async (t) => {
  const dir = tmp();
  const outside = tmp();
  try {
    writeFileSync(path.join(outside, 'secret-1.0.zip'), 'secret');
    try { symlinkSync(path.join(outside, 'secret-1.0.zip'), path.join(dir, 'Bridge-1.0.zip'), 'file'); }
    catch { t.skip('这台机器不让建符号链接'); return; }
    const { packages } = await scanPackages(dir);
    assert.deepEqual(packages, []);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test('latestRelease：同版本同类型按修改时间新的在前', async () => {
  const dir = tmp();
  try {
    writeFileSync(path.join(dir, 'A-1.2.zip'), 'a');
    writeFileSync(path.join(dir, 'B-1.2.zip'), 'b');
    utimesSync(path.join(dir, 'A-1.2.zip'), new Date(2000, 1, 1), new Date(2000, 1, 1));
    const rel = latestRelease((await scanPackages(dir)).packages);
    assert.equal(rel.files[0].name, 'B-1.2.zip');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('parseRange', () => {
  assert.deepEqual(parseRange(undefined, 100), { start: 0, end: 99, partial: false });
  assert.deepEqual(parseRange('bytes=10-19', 100), { start: 10, end: 19, partial: true });
  assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99, partial: true });
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99, partial: true });
  assert.deepEqual(parseRange('bytes=50-500', 100), { start: 50, end: 99, partial: true });
  assert.deepEqual(parseRange('bytes=0-1,5-6', 100), { start: 0, end: 99, partial: false });   // 多段：忽略、整份发
  assert.deepEqual(parseRange('bytes=100-', 100), { invalid: true });
  assert.deepEqual(parseRange('bytes=20-10', 100), { invalid: true });
  assert.deepEqual(parseRange('bytes=-0', 100), { invalid: true });
});

test('dispositionOf：中文名给 filename*，回落名只有 ASCII', () => {
  const d = dispositionOf('Bridge 中文-1.0.zip');
  assert.match(d, /^attachment; filename="Bridge __-1\.0\.zip"; filename\*=UTF-8''Bridge%20%E4%B8%AD%E6%96%87-1\.0\.zip$/);
});

test('sha256Of 与 sendPackage：整份、Range、HEAD', async () => {
  const dir = tmp();
  const body = crypto.randomBytes(300_000);
  writeFileSync(path.join(dir, 'Bridge-1.0.zip'), body);
  const { packages } = await scanPackages(dir);
  const pkg = packages[0];
  assert.equal(await sha256Of(pkg), crypto.createHash('sha256').update(body).digest('hex'));
  const server = http.createServer((req, res) => { sendPackage(req, res, dir, pkg); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  try {
    let r = await httpReq(base);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'application/zip');
    assert.equal(r.headers.get('accept-ranges'), 'bytes');
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(body));
    r = await httpReq(base, { headers: { Range: 'bytes=1000-1999' } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), `bytes 1000-1999/${body.length}`);
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(body.subarray(1000, 2000)));
    r = await httpReq(base, { headers: { Range: `bytes=${body.length}-` } });
    assert.equal(r.status, 416);
    r = await httpReq(base, { method: 'HEAD' });
    assert.equal(r.status, 200);
    assert.equal(Number(r.headers.get('content-length')), body.length);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sendPackage：文件不在包目录里（列表被篡改）回 404', async () => {
  const dir = tmp();
  const other = tmp();
  writeFileSync(path.join(other, 'Bridge-1.0.zip'), 'x');
  const fake = { name: 'Bridge-1.0.zip', kind: 'zip', size: 1, mtimeMs: 0, file: path.join(other, 'Bridge-1.0.zip') };
  const server = http.createServer((req, res) => { sendPackage(req, res, dir, fake); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await httpReq(`http://127.0.0.1:${server.address().port}/`);
    assert.equal(r.status, 404);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

// ── 扫描之后文件变了：发的时候按当时重新取的大小算 Range 与长度，换成链接的不发 ──

async function serveOnce(dir, pkg, fn) {
  const server = http.createServer((req, res) => { sendPackage(req, res, dir, pkg); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try { return await fn(`http://127.0.0.1:${server.address().port}/`); } finally { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); }
}

test('sendPackage：扫描后文件变小了，按新大小发（整份、HEAD、越界 Range 回 416）', async () => {
  const dir = tmp();
  try {
    const file = path.join(dir, 'Bridge-1.0.zip');
    writeFileSync(file, crypto.randomBytes(5000));
    const { packages } = await scanPackages(dir);
    const pkg = packages[0];
    assert.equal(pkg.size, 5000);
    const now = Buffer.from('shrunk to this');
    writeFileSync(file, now);
    await serveOnce(dir, pkg, async (base) => {
      let r = await httpReq(base);
      assert.equal(r.status, 200);
      assert.equal(Number(r.headers.get('content-length')), now.length);
      assert.ok(Buffer.from(await r.arrayBuffer()).equals(now));
      r = await httpReq(base, { method: 'HEAD' });
      assert.equal(Number(r.headers.get('content-length')), now.length);
      r = await httpReq(base, { headers: { Range: 'bytes=1000-1999' } });
      assert.equal(r.status, 416);
      assert.equal(r.headers.get('content-range'), `bytes */${now.length}`);
      r = await httpReq(base, { headers: { Range: 'bytes=2-' } });
      assert.equal(r.status, 206);
      assert.equal(r.headers.get('content-range'), `bytes 2-${now.length - 1}/${now.length}`);
      assert.ok(Buffer.from(await r.arrayBuffer()).equals(now.subarray(2)));
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sendPackage：扫描后包被换成符号链接（指向目录里的隐藏文件或别的包）回 404（能建链接的系统上才测）', async (t) => {
  const dir = tmp();
  try {
    const file = path.join(dir, 'Bridge-1.0.zip');
    writeFileSync(file, 'real');
    writeFileSync(path.join(dir, '.secret.zip'), 'secret');
    writeFileSync(path.join(dir, 'Bridge-0.9.zip'), 'other');
    const { packages } = await scanPackages(dir);
    const pkg = packages.find((p) => p.name === 'Bridge-1.0.zip');
    rmSync(file);
    try { symlinkSync(path.join(dir, '.secret.zip'), file); } catch { t.skip('这台机器建不了符号链接'); return; }
    await serveOnce(dir, pkg, async (base) => {
      const r = await httpReq(base);
      assert.equal(r.status, 404);
      assert.doesNotMatch(await r.text(), /secret/);
    });
    rmSync(file);
    symlinkSync(path.join(dir, 'Bridge-0.9.zip'), file);
    await serveOnce(dir, pkg, async (base) => {
      const r = await httpReq(base);
      assert.equal(r.status, 404);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sendPackage：扫描后包被删了回 404', async () => {
  const dir = tmp();
  try {
    writeFileSync(path.join(dir, 'Bridge-1.0.zip'), 'x');
    const { packages } = await scanPackages(dir);
    rmSync(path.join(dir, 'Bridge-1.0.zip'));
    await serveOnce(dir, packages[0], async (base) => assert.equal((await httpReq(base)).status, 404));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
