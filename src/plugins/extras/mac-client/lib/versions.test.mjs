import test from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, versionFromName, isNewer, validVersion } from './versions.mjs';

test('compareVersions：逐段按数字比，缺的段当 0（与桌面客户端同一口径）', () => {
  assert.ok(compareVersions('2026.11.25.1430', '2026.11.25.0905') > 0);
  assert.ok(compareVersions('2026.11.9.0000', '2026.11.10.0000') < 0);   // 按数字，不按字典序
  assert.equal(compareVersions('8.97', '8.97.0'), 0);
  assert.ok(compareVersions('8.100', '8.99') > 0);
  assert.ok(compareVersions('1.2.3', '') > 0);
  assert.equal(compareVersions('', ''), 0);
});

test('versionFromName：取文件名里第一个带点的数字串', () => {
  assert.equal(versionFromName('Bridge-2026.11.25.1430-mac-arm64.zip'), '2026.11.25.1430');
  assert.equal(versionFromName('Bridge_8.97_mac.dmg'), '8.97');
  assert.equal(versionFromName('Bridge-mac-arm64.zip'), '');
  assert.equal(versionFromName('Bridge-64.zip'), '');
});

test('isNewer：客户端没报版本算新；一样或更旧不算', () => {
  assert.equal(isNewer('2026.11.25.1430', ''), true);
  assert.equal(isNewer('2026.11.25.1430', '2026.11.25.1430'), false);
  assert.equal(isNewer('2026.11.25.1430', '2026.11.26.0000'), false);
  assert.equal(isNewer('2026.11.25.1430', '2026.11.24.2359'), true);
  assert.equal(isNewer('', '1.0'), false);
});

test('validVersion：只收数字开头的短串', () => {
  assert.equal(validVersion('2026.11.25.1430'), true);
  assert.equal(validVersion('1.0.0-beta+abc'), true);
  assert.equal(validVersion('v1.0'), false);
  assert.equal(validVersion('1.0 <script>'), false);
  assert.equal(validVersion('1'.repeat(41)), false);
});
