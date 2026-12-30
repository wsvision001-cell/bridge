// 把安装包与功能扩展离线包发到 GitHub Release（公开仓库），供客户端「先镜像后中继」下载。
//
//   node build\publish-github.mjs [--dist <目录>] [--repo <owner/name>] [--legacy-repo <owner/name>|none] [--allow-untagged] [--dry-run] [--manifest-only]
//
// 发到哪：11-24 起发布并进开源库 Wode44398/bridge（源码与安装包同一个库，Release 的标签就是开源库里那次同步的提交）。
// 发之前开源库必须已有同名标签 v<version>（bridge-oss 里同步、提交、打标签、推送）；没有就拒发——gh 会在默认分支
// 最新提交上自动打标签，Release 就对不上源码了。确实要先发包再补源码时加 --allow-untagged。
// 旧发布库 Wode44398/claude-bridge-releases 11-24 已归档（Latest 停在 2026.11.24.0643，装着更早版本的先升到它、再改问新库），
// 所以默认不再碰旧库。--legacy-repo <owner/repo>：正式版发完往那个库建同名 Release、只放这份公开版 latest.json（镜像都
// 指向新库；服务端与客户端的下载白名单只认 GitHub 域名、不认仓库），那个库已有这一版的完整发布就不动它；手机 App 的
// 历史条目新库没有时也从它的 Latest 清单补。只在又要给一个旧发布库续命时用。
//
// 读 <dist>\latest.json（make-installer.ps1 写的；-OutDir 出到别处就用 --dist 指过去）：
// tag = v<version>，资产 = 安装包 + latest.json 里列的离线包（文件在 client\dist\modules）+ 一份公开版 latest.json。
// 已有同名 release 就补传 / 覆盖资产（--clobber），没有就新建。传完逐个以匿名身份试拉（Range + 长度），
// 不通就报错退出——别让客户端白试一轮镜像。
// 需要 gh CLI 已登录且对目标仓库有写权限。make-installer 要把 GitHub 的下载地址模板写进镜像清单
// （build\mirrors.json 或 -Mirrors），客户端才会去 GitHub 下：
//   https://github.com/<owner>/<name>/releases/download/v{version}/{file}
//
// 公开版 latest.json（S10 上游更新源）：第三方服务器和桌面安装包里的本机服务端没有自己的发版目录，
// 服务端 runtime/client-release.mjs 默认去问 releases/latest/download/latest.json，有新版就把清单转给它的客户端。
// 它和 dist\latest.json 是同一份内容，只是镜像一律换成这个公开仓库的下载地址（安装包和每个离线包各一条）、
// 去掉中继路径 downloadPath：dist 里那份可能还列着私有对象存储——公开清单里出现它，任何人都能拿去刷流量。
// --manifest-only：只补传 / 覆盖公开版 latest.json（release 必须已存在），不重传几百 MB 的安装包与离线包。
//   上传前先核对 release 上现有的资产就是清单说的那些（安装包 + 每个离线包都在、大小对、gh 给得出 digest 时 sha256 也对，
//   再匿名 Range 探一次——客户端就是这么下的），对不上就不传：这份清单是所有第三方服务端的上游更新源，镜像又只有
//   GitHub 这一条，清单和资产不一致就是全员更新失败。--dry-run --manifest-only 也跑这遍核对（只读），不上传。
// 仓库名要和 make-installer.ps1 的 -ReleaseRepo 一致：安装包里随包走的扩展清单（installer\modules.json）按它拼 GitHub 镜像。
// --apk <ClaudeBridge-offline-<code>.apk>：手机 App 一起发（必须是同一份公开源码 BRIDGE_EDITION=public 出的包）。
//   传成 release 资产，公开版 latest.json 加 android 条目——服务端 runtime/apk-source.mjs 按它给手机发「≤ 服务端」的那一版。
//   android 是数组：这一版排最前，接着保留上一个 Latest 清单里的历史条目（最多 5 条、地址带各自的版本标签），
//   旧服务端才找得到自己那一版。版本名与说明读 client\ 上一级的 src/config/versions.mjs（必须和 apk 的 versionCode 一致）。

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkMirror } from './publish-mirror.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_ROOT = path.resolve(HERE, '..');
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const DRY = argv.includes('--dry-run');
const MANIFEST_ONLY = argv.includes('--manifest-only');
// --prerelease：发成 GitHub 预发布（标题带 Beta、不占 releases/latest；只认正式版的更新检查和群公告都不会把它当新版）
const PRERELEASE = argv.includes('--prerelease');
const REPO = opt('repo', 'Wode44398/bridge');
const LEGACY_ARG = String(opt('legacy-repo', '') || '');
const LEGACY = /^(none|off|false)?$/i.test(LEGACY_ARG) || LEGACY_ARG.toLowerCase() === REPO.toLowerCase() ? '' : LEGACY_ARG;
const ALLOW_UNTAGGED = argv.includes('--allow-untagged');
const DIST = path.resolve(opt('dist', path.join(CLIENT_ROOT, 'dist')));

const gh = (args, { quiet = false } = {}) => execFileSync('gh', args, { encoding: 'utf8', stdio: quiet ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'inherit'] });

const latest = JSON.parse(readFileSync(path.join(DIST, 'latest.json'), 'utf8').replace(/^﻿/, ''));
const tag = 'v' + latest.version;

// 只有发行流程产出的公开版（BRIDGE_EDITION=public）才能发往公开 Release。
// 完整前端资源由固定快照与素材清单核对。三处都要是 public：make-installer 写进 latest.json 的 edition
// （来自 stage.ps1 的 stage-meta.json）、pack-modules.mjs 写的 dist\modules\modules.json（缺省视为 private）；
// Codex 与其他扩展一样允许发布；私有版仍走自己的分发渠道。--dry-run 同样检查。
{
  const why = [];
  if (latest.edition !== 'public') why.push(`dist\\latest.json 的 edition 是 ${latest.edition || '(没写，按私有版)'}`);
  const modsFile = path.join(CLIENT_ROOT, 'dist', 'modules', 'modules.json');
  if (latest.modules && Object.keys(latest.modules).length) {
    let modsEdition = 'private';
    try { modsEdition = JSON.parse(readFileSync(modsFile, 'utf8').replace(/^\uFEFF/, '')).edition || 'private'; } catch { /* 读不到按私有版 */ }
    if (modsEdition !== 'public') why.push(`dist\\modules\\modules.json 的 edition 是 ${modsEdition}`);
  }
  if (why.length) {
    console.error(`拒绝发往公开仓库 ${REPO}：这不是公开版出包——${why.join('；')}。`);
    console.error('公开版：BRIDGE_EDITION=public 下重跑 stage.ps1、pack-modules.mjs、make-installer.ps1。私有版走自己的分发渠道。');
    process.exit(1);
  }
}
const assetUrl = (name) => `https://github.com/${REPO}/releases/download/${tag}/${encodeURIComponent(name)}`;
const assets = [{ file: path.join(DIST, latest.file), meta: latest }];
for (const [id, m] of Object.entries(latest.modules || {})) assets.push({ file: path.join(CLIENT_ROOT, 'dist', 'modules', m.file), meta: m, id });

// 手机 App（--apk）：版本号从文件名取，和 versions.mjs 对不上就拒发（包和这份源码不是同一次构建）
let android = null;
const APK = opt('apk', '');
if (APK) {
  const file = path.resolve(APK);
  if (!existsSync(file)) throw new Error('缺文件：' + file);
  const code = Number((/ClaudeBridge-offline-(\d+)\.apk$/i.exec(path.basename(file)) || [])[1]);
  if (!code) throw new Error(`--apk 要传 build-apk.ps1 出的 ClaudeBridge-offline-<versionCode>.apk：${file}`);
  const vsrc = readFileSync(path.join(CLIENT_ROOT, '..', 'src', 'config', 'versions.mjs'), 'utf8');
  const vget = (k) => ((new RegExp(`export const ${k} = '?([^';\\r\\n]*)'?;`)).exec(vsrc) || [])[1] || '';
  if (Number(vget('APP_VERSION_CODE')) !== code) throw new Error(`apk 是 ${code}，这份源码的 versions.mjs 是 ${vget('APP_VERSION_CODE')}：不是同一次构建`);
  const buf = readFileSync(file);
  android = { code, name: vget('APP_VERSION_NAME'), notes: vget('APP_RELEASE_NOTES'), size: buf.length, sha256: createHash('sha256').update(buf).digest('hex'), url: assetUrl(path.basename(file)) };
  assets.push({ file, meta: { size: android.size, sha256: android.sha256 }, apk: true });
}
// 上一个 Latest 清单里的 android 历史（经 gh 拉，不受本机直连 GitHub 抽风影响）；拉不到就只发这一版。
// sameTag：旧库的 Latest 可能就是这一版（新库补发同一版时），它的历史照样要
function previousAndroid(repo = REPO, { sameTag = false } = {}) {
  try {
    const prevTag = JSON.parse(gh(['release', 'view', '--repo', repo, '--json', 'tagName'], { quiet: true })).tagName;
    if (!prevTag || (prevTag === tag && !sameTag)) return [];
    const m = JSON.parse(gh(['release', 'download', prevTag, '--repo', repo, '--pattern', 'latest.json', '--output', '-'], { quiet: true }).replace(/^﻿/, ''));
    const list = Array.isArray(m.android) ? m.android : (m.android ? [m.android] : []);
    return list.filter((e) => e && e.code && /^https:\/\//.test(String(e.url || '')));
  } catch (e) { console.log('⚠ 读不到 ' + repo + ' 上一版清单的 android 历史（' + String(e?.message || e).split('\n')[0] + '）'); return []; }
}
if (!MANIFEST_ONLY) {
  for (const a of assets) {
    if (!existsSync(a.file)) throw new Error('缺文件：' + a.file);
    if (a.meta.size && statSync(a.file).size !== a.meta.size) throw new Error(`文件和清单对不上：${a.file}`);
  }
}

// 公开版清单：镜像只留本仓库的下载地址，去掉中继路径
const publicManifest = { ...latest, mirrors: [assetUrl(latest.file)] };
delete publicManifest.downloadPath;
if (latest.modules && typeof latest.modules === 'object') {
  publicManifest.modules = Object.fromEntries(Object.entries(latest.modules)
    .map(([id, m]) => [id, { ...m, mirrors: [assetUrl(m.file)] }]));
}
if (android) {
  const seen = new Set([android.code]);
  // 新库刚开张时没有上一版：历史从旧库的 Latest 清单补（那些 apk 的地址仍指旧库，旧库归档后照样下得到）
  const hist = [...previousAndroid(), ...(LEGACY ? previousAndroid(LEGACY, { sameTag: true }) : [])]
    .filter((e) => !seen.has(e.code) && seen.add(e.code)).sort((a, b) => b.code - a.code);
  publicManifest.android = [android, ...hist].slice(0, 5);
}
const manifestDir = mkdtempSync(path.join(os.tmpdir(), 'bridge-release-manifest-'));
const manifestFile = path.join(manifestDir, 'latest.json');   // 资产名取文件名：必须就叫 latest.json
writeFileSync(manifestFile, JSON.stringify(publicManifest, null, 2) + '\n');
process.on('exit', () => { try { rmSync(manifestDir, { recursive: true, force: true }); } catch { /* 临时目录 */ } });

const moduleRows = assets.filter((a) => a.id).map((a) => `| \`${a.meta.file}\` | ${(a.meta.size / 1048576).toFixed(1)} MB |`).join('\n');
const notes = [
  latest.notes || '',
  '',
  '**Windows**: run `' + latest.file + '`. Optional modules: download the matching package below and install it under **Settings → Manage plugins** (**Upload offline package**). Packages must come from this same release.',
  '',
  '| Module package | Size |',
  '|---|---|',
  moduleRows,
  '',
  `SHA-256 (installer): \`${latest.sha256}\``,
  ...(android ? ['', `**Android**: \`${path.basename(APK)}\` (app ${android.name}, code ${android.code}). Servers on this release offer it to their phones automatically. SHA-256: \`${android.sha256}\``] : []),
].join('\n');

console.log(`仓库 ${REPO}，release ${tag}，${MANIFEST_ONLY ? '只传公开版 latest.json' : assets.length + ' 个资产 + 公开版 latest.json'}`);
if (!MANIFEST_ONLY) for (const a of assets) console.log(`  ${path.basename(a.file)}（${(statSync(a.file).size / 1048576).toFixed(1)} MB）`);
console.log(`  latest.json（镜像：${publicManifest.mirrors[0]}${publicManifest.modules ? ' 等 ' + (1 + Object.keys(publicManifest.modules).length) + ' 条' : ''}）`);

// --manifest-only 不重传资产：清单发出去之前，release 上的资产必须就是清单里写的那些（见文件头）。回问题列表，空 = 全对。
async function verifyReleaseAssets() {
  let remote;
  try {
    remote = JSON.parse(gh(['release', 'view', tag, '--repo', REPO, '--json', 'assets'], { quiet: true })).assets || [];
  } catch (e) {
    const why = String(e?.stderr || e?.message || e).trim().split(/\r?\n/)[0];
    return [`读不到 release ${tag} 的资产列表（${why}）——还没发过就先不带 --manifest-only 整个发一次`];
  }
  const problems = [];
  for (const a of assets) {
    const name = path.basename(a.file);
    const hit = remote.find((r) => r.name === name);
    if (!hit) { problems.push(`${name}：release 里没有`); continue; }
    if (a.meta.size && Number(hit.size) !== Number(a.meta.size)) { problems.push(`${name}：release 里 ${hit.size} 字节，清单写 ${a.meta.size}`); continue; }
    // 新版 gh 带 digest（"sha256:…"）；老版没有就只靠大小和下面的匿名探测
    const digest = String(hit.digest || '').replace(/^sha256:/i, '').toLowerCase();
    if (digest && a.meta.sha256 && digest !== String(a.meta.sha256).toLowerCase()) { problems.push(`${name}：sha256 和清单对不上`); continue; }
    const r = await checkMirror(assetUrl(name), a.meta).catch((e) => ({ ok: false, reason: e.message }));
    if (!r.ok) { problems.push(`${name}：匿名下载不通 —— ${r.reason}`); continue; }
    console.log(`  ✓ ${name}${digest ? '（大小、sha256 一致）' : '（大小一致；这版 gh 不给 digest，没核 sha256）'}`);
  }
  return problems;
}
if (MANIFEST_ONLY) {
  console.log(`\n核对 release ${tag} 上的资产…`);
  const problems = await verifyReleaseAssets();
  if (problems.length) {
    for (const p of problems) console.log(`  ✗ ${p}`);
    console.error(`\nrelease 上的资产和 ${path.join(DIST, 'latest.json')} 对不上，不传公开版 latest.json。` +
      '\n这份清单是第三方服务端的上游更新源：对不上的清单发出去，所有经它更新的客户端都会下载失败。' +
      '\n本地清单是新出的包：不带 --manifest-only 整个发一次；本地清单被覆盖了：用 --dist 指回当初发版的那份。');
    process.exit(1);
  }
}
if (DRY) { console.log('\n（dry-run）不上传。公开版 latest.json：\n' + JSON.stringify(publicManifest, null, 2) + '\n\n发布说明：\n' + notes); process.exit(0); }

// Release 要对得上源码：开源库里得先有这个标签（见文件头）
if (!ALLOW_UNTAGGED) {
  try { gh(['api', `repos/${REPO}/git/ref/tags/${tag}`], { quiet: true }); }
  catch { console.error(`${REPO} 还没有标签 ${tag}：先在 bridge-oss 同步、提交、打标签 ${tag} 并推送，再发。确实要先发包就加 --allow-untagged。`); process.exit(1); }
}
let exists = true;
try { gh(['release', 'view', tag, '--repo', REPO], { quiet: true }); } catch { exists = false; }
if (MANIFEST_ONLY && !exists) throw new Error(`release ${tag} 还不存在：先不带 --manifest-only 整个发一次`);
const files = [...(MANIFEST_ONLY ? [] : assets.map((a) => a.file)), manifestFile];
if (exists) {
  console.log('release 已存在，补传 / 覆盖资产…');
  gh(['release', 'upload', tag, ...files, '--repo', REPO, '--clobber']);
} else {
  console.log('新建 release…');
  gh(['release', 'create', tag, ...files, '--repo', REPO, '--title', `Bridge ${latest.version}${PRERELEASE ? ' Beta' : ''}`, '--notes', notes, ...(PRERELEASE ? ['--prerelease', '--latest=false'] : ['--latest'])]);
}

// 匿名可下检查：用 make-installer 写进清单的 GitHub 镜像地址（没有就按标准下载地址拼）
let bad = 0;
if (!MANIFEST_ONLY) {
  for (const a of assets) {
    const name = path.basename(a.file);
    const url = (a.meta.mirrors || []).find((u) => u.includes('github.com/' + REPO + '/')) || assetUrl(name);
    const r = await checkMirror(url, a.meta).catch((e) => ({ ok: false, reason: e.message }));
    console.log(`${r.ok ? '✓' : '✗'} ${name}${r.ok ? '' : ' —— ' + r.reason}`);
    if (!r.ok) bad++;
  }
}

// 公开版清单：这个 release 下的那份要拉得到、内容对得上；releases/latest 指的是不是它只提示（可能有意发的不是最新）
async function fetchManifest(url) {
  try {
    const res = await fetch(url, { cache: 'no-store', redirect: 'follow', signal: AbortSignal.timeout(30_000) });
    if (!res.ok) return { error: 'HTTP ' + res.status };
    return { json: JSON.parse((await res.text()).replace(/^﻿/, '')) };
  } catch (e) { return { error: String(e?.message || e) }; }
}
{
  const r = await fetchManifest(assetUrl('latest.json'));
  const ok = r.json && r.json.version === latest.version && r.json.sha256 === latest.sha256;
  console.log(`${ok ? '✓' : '✗'} latest.json${ok ? '' : ' —— ' + (r.error || '内容和本地清单对不上（版本 / sha256）')}`);
  if (!ok) bad++;
  const feed = `https://github.com/${REPO}/releases/latest/download/latest.json`;
  const f = await fetchManifest(feed);
  if (!f.json) console.log(`⚠ 上游更新源 ${feed} 拉不到（${f.error}）：服务端检查不到新版。确认这个 release 被标成了 Latest。`);
  else if (f.json.version !== latest.version) console.log(`⚠ 上游更新源当前指向 ${f.json.version}（不是 ${latest.version}）：要它生效，把 ${tag} 标成 Latest。`);
  else console.log('✓ 上游更新源已指向这一版');
}
// 过渡：往旧库放同名 Release，只含这份 latest.json（见文件头）。预发布不放——旧版的更新检查只认正式版
if (LEGACY && !PRERELEASE) {
  let la = null;
  try { la = JSON.parse(gh(['release', 'view', tag, '--repo', LEGACY, '--json', 'assets'], { quiet: true })).assets || []; } catch { la = null; }
  if (la && la.some((a) => a.name !== 'latest.json')) console.log(`旧库 ${LEGACY} 已有 ${tag} 的完整发布，不动它`);
  else if (bad) console.log(`⚠ 新库这一版有项目没核对通过，先不往旧库 ${LEGACY} 放更新清单（装着旧版的服务端暂时看不到这一版）`);
  else {
    const legacyNotes = [
      `This release lives at https://github.com/${REPO}/releases/tag/${tag} (downloads, notes and source). This repository now only keeps \`latest.json\` so that older installs keep receiving updates.`,
      '',
      `这一版发布在 https://github.com/${REPO}/releases/tag/${tag}（下载、说明和源码都在那里）。本仓库只放一份 latest.json，让装着旧版的电脑照样收得到更新。`,
    ].join('\n');
    if (la) gh(['release', 'upload', tag, manifestFile, '--repo', LEGACY, '--clobber']);
    else gh(['release', 'create', tag, manifestFile, '--repo', LEGACY, '--title', `Bridge ${latest.version}`, '--notes', legacyNotes, '--latest']);
    const lf = await fetchManifest(`https://github.com/${LEGACY}/releases/latest/download/latest.json`);
    if (lf.json && lf.json.version === latest.version) console.log(`✓ 旧库 ${LEGACY} 的更新源也指向这一版（只放了 latest.json，镜像指向 ${REPO}）`);
    else { console.log(`✗ 旧库 ${LEGACY} 的更新源没指到这一版（${lf.error || '版本 ' + (lf.json && lf.json.version)}）`); bad++; }
  }
}
if (!(latest.mirrors || []).some((u) => u.includes('github.com/' + REPO + '/'))) {
  console.log('\n⚠ dist\\latest.json 的镜像里没有这个 GitHub 仓库——客户端（经中继）不会去这里下。把下面的模板加进 build\\mirrors.json（或 -Mirrors）重新出包：');
  console.log(`  https://github.com/${REPO}/releases/download/v{version}/{file}`);
  console.log('  （公开版 latest.json 不受影响：它的镜像总是这个仓库的地址。）');
}
process.exitCode = bad ? 1 : 0;
