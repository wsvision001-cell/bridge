'use strict';

// macOS 一键自更新：GitHub Releases 优先、服务端插件（/client/mac/version）兜底。
// 安全防线（缺一不可，校验不过绝不替换）：
//   1. 下载到临时目录（先写 .partial），必须有 sha256 且逐字节校验通过；无校验码退回手动流程；
//   2. ditto -x -k 解压，顶层必须正好有一个 Bridge.app（非符号链接），且内部无指向 bundle 外部的符号链接；
//   3. Info.plist 的 CFBundleIdentifier 与当前运行应用一致；version.json 版本号 = 预期版本且严格高于当前版本（禁止降级）；
//   4. codesign --verify --deep --strict 通过；
//   5. 用当前应用的 designated requirement（codesign -d -r-）校验新包（codesign -v -R=...），确保签名主体一致；
//      当前应用为临时签名（ad-hoc / cdhash）时拒绝一键替换，退回手动流程；
//   6. 全部通过后再清 com.apple.quarantine；
//   7. 目标 bundle 不可位于 /AppTranslocation/、只读卷或当前用户不可写目录，否则退回手动流程；
//   8. 脱离主进程的 bash 辅助脚本负责等待旧进程退出（最多 60s）→ 备份旧包到 userData/update-backup → 移入新包 → open 启动
//      → 20s 内若进程已退出且未见就绪标记则自动回滚（进程仍在运行等待系统弹窗时不回滚）。
// 所有错误文字与日志一律经 redact() 抹掉能力基址里的 /d/<令牌>；非 macOS 返回空操作。

const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const i18n = require('../i18n.cjs');
const shell = require('./mac-shell.cjs');
const macUpdate = require('./mac-update.cjs');

const MENU = 'mac-update';
const mt = (zh, p) => i18n.tc(MENU, zh, p);

const ITEM_ID = macUpdate.ITEM_ID;
const SOURCE_CONFIG_PATH = path.join(__dirname, 'mac-update-source.json');
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
const SHA256_DIGEST_RE = /^sha256:([0-9a-f]{64})$/i;
const VERSION_PART_RE = '\\d{4}\\.\\d{2}\\.\\d{2}\\.\\d{4}';
const GITHUB_TIMEOUT_MS = 15_000;
const EXEC_TIMEOUT_MS = 120_000;
const PENDING_FILE = 'update-pending.json';
const OK_MARKER_PREFIX = 'update-ok-';

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 默认执行外部命令：回 { stdout, stderr }，非 0 退出码抛错（附 stdout / stderr / code）。 */
function defaultExecFile(file, args, opts = {}) {
  return new Promise((resolve, reject) => {
    childProcess.execFile(file, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: EXEC_TIMEOUT_MS, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = String(stdout || '');
        err.stderr = String(stderr || '');
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/** 默认脱离主进程拉起辅助脚本。 */
function defaultSpawnDetached(file, args) {
  const child = childProcess.spawn(file, args, { detached: true, stdio: 'ignore' });
  child.unref();
  return child;
}

/** 读取更新源配置（mac-update-source.json）；githubRepo 为空或格式不合法时关闭 GitHub 来源。 */
function readUpdateSource(configPath = SOURCE_CONFIG_PATH, fsImpl = fs) {
  try {
    const raw = JSON.parse(fsImpl.readFileSync(configPath, 'utf8'));
    const repo = typeof raw?.githubRepo === 'string' ? raw.githubRepo.trim() : '';
    return GITHUB_REPO_RE.test(repo) ? repo : '';
  } catch {
    return '';
  }
}

/** 校验公开下载直链：必须 https 且不能带账号密码。 */
function validHttpsUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 2048) return '';
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' && !u.username && !u.password) return raw;
  } catch { /* 不是合法网址 */ }
  return '';
}

/**
 * 解析 GitHub /releases?per_page=30 的 JSON 数组：
 *   · 跳过草稿（draft === true），保留预发布（prerelease === true）；
 *   · 在所有 release 的 assets 里匹配 ^Bridge-mac-<arch>-(\d{4}\.\d{2}\.\d{2}\.\d{4})\.zip$；
 *   · 取版本号最大的那个；browser_download_url 必须是 https；
 *   · sha256 从 asset.digest（sha256:<64位hex>）读取；缺失或格式不对时 sha256 为空（不可一键替换）。
 */
function parseGithubReleases(releases, { arch = process.arch, compare = macUpdate.compareVersions } = {}) {
  if (!Array.isArray(releases)) return null;
  const safeArch = typeof arch === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(arch) ? arch : '';
  if (!safeArch) return null;
  const assetRe = new RegExp(`^Bridge-mac-${escapeRe(safeArch)}-(${VERSION_PART_RE})\\.zip$`);
  let best = null;
  for (const rel of releases) {
    if (!rel || typeof rel !== 'object' || rel.draft === true) continue;
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    for (const asset of assets) {
      if (!asset || typeof asset !== 'object' || typeof asset.name !== 'string') continue;
      const m = assetRe.exec(asset.name);
      if (!m) continue;
      const downloadUrl = validHttpsUrl(asset.browser_download_url);
      if (!downloadUrl) continue;
      const version = m[1];
      const dm = typeof asset.digest === 'string' ? SHA256_DIGEST_RE.exec(asset.digest.trim()) : null;
      const sha256 = dm ? dm[1].toLowerCase() : '';
      const candidate = {
        version,
        source: 'github',
        downloadUrl,
        fileName: asset.name,
        ...(sha256 ? { sha256 } : {}),
        ...(Number.isFinite(asset.size) && asset.size > 0 ? { size: Math.floor(asset.size) } : {}),
        ...(typeof rel.body === 'string' && rel.body.trim() ? { notes: rel.body.trim().slice(0, 500) } : {}),
        prerelease: rel.prerelease === true,
      };
      if (!best) { best = candidate; continue; }
      const cmp = compare(candidate.version, best.version);
      if (cmp > 0 || (cmp === 0 && !candidate.prerelease && best.prerelease)) best = candidate;
    }
  }
  return best;
}

/** 查 GitHub Releases。网络错 / 超时 / 5xx / 403 / 429 抛带 fallback:true 的错误供调用方回退服务端。 */
async function lookupGithub({ repo, fetchImpl = globalThis.fetch, arch = process.arch, current, compare = macUpdate.compareVersions, timeoutMs = GITHUB_TIMEOUT_MS }) {
  const url = `https://api.github.com/repos/${repo}/releases?per_page=30`;
  let res;
  try {
    res = await fetchImpl(url, {
      cache: 'no-store',
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Bridge-Desktop' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw Object.assign(new Error(mt('连接 GitHub 失败：{reason}', { reason: String(error?.message || error) })), { fallback: true });
  }
  if (res.status === 403 || res.status === 429 || res.status >= 500) {
    throw Object.assign(new Error(mt('GitHub 返回 {status}', { status: res.status })), { fallback: true, status: res.status });
  }
  if (!res.ok) {
    throw Object.assign(new Error(mt('GitHub 返回 {status}', { status: res.status })), { fallback: false, status: res.status });
  }
  let data;
  try { data = await res.json(); } catch (error) {
    throw Object.assign(new Error(mt('GitHub 返回格式不对：{reason}', { reason: String(error?.message || error) })), { fallback: true });
  }
  const latest = parseGithubReleases(data, { arch, compare });
  if (!latest) return { status: 'unknown', current, source: 'github' };
  return { status: compare(latest.version, current) > 0 ? 'available' : 'latest', current, latest, source: 'github' };
}

/**
 * 组合查询：GitHub 优先，仅在 GitHub 请求失败（网络错 / 超时 / 5xx / 403 / 429）时回退服务端插件。
 * GitHub 明确回答「没有更新」（latest）或「没有本架构包」（unknown）时不再查服务端。
 */
async function lookupCombined({
  githubRepo = '', fetchGithub = null, fetchServerJson = null, current, arch = process.arch,
  compare = macUpdate.compareVersions, fetchImpl = globalThis.fetch, log = () => {},
}) {
  let githubError = null;
  if (githubRepo) {
    try {
      const gh = fetchGithub
        ? await fetchGithub({ repo: githubRepo, current, arch, compare })
        : await lookupGithub({ repo: githubRepo, fetchImpl, arch, current, compare });
      return gh;
    } catch (error) {
      if (!error?.fallback) throw error;
      githubError = error;
      log('[update] GitHub 检查失败，回退服务端：' + String(error.message || error));
    }
  }
  if (!fetchServerJson) {
    if (githubError) throw githubError;
    return { status: 'unknown', current, source: 'server' };
  }
  try {
    const res = await macUpdate.lookup({ fetchJson: fetchServerJson, current, compare });
    if (res.latest) res.latest = { ...res.latest, source: 'server' };
    return { ...res, source: 'server' };
  } catch (serverError) {
    if (githubError) throw serverError;
    throw serverError;
  }
}

/** 从可执行文件路径（app.getPath('exe')）向上找所在的 .app 目录；找不到回空串。 */
function findCurrentAppBundle(exePath) {
  if (typeof exePath !== 'string' || !exePath) return '';
  let cur = path.resolve(exePath);
  for (let i = 0; i < 12; i++) {
    if (cur.endsWith('.app')) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return '';
}

/**
 * 判定当前运行的 bundle 能否一键替换：
 * 拒绝 /AppTranslocation/、非 .app、只读卷、或所在目录 / bundle 对当前用户不可写。
 */
function checkTargetBundle({ bundlePath, fsImpl = fs, isReadOnlyVolume = null }) {
  if (!bundlePath || !bundlePath.endsWith('.app')) {
    return { ok: false, code: 'not-app-bundle', reason: mt('当前不是从 Bridge.app 应用包运行，无法一键替换。') };
  }
  if (bundlePath.includes('/AppTranslocation/') || bundlePath.includes('\\AppTranslocation\\')) {
    return { ok: false, code: 'translocated', reason: mt('应用正在系统的隔离路径（App Translocation）下运行，请先将 Bridge.app 移到“应用程序”文件夹，或手动替换。') };
  }
  if (typeof isReadOnlyVolume === 'function') {
    try {
      if (isReadOnlyVolume(bundlePath)) {
        return { ok: false, code: 'read-only-volume', reason: mt('应用位于只读磁盘卷上，无法直接替换，请改用手动替换。') };
      }
    } catch { /* 继续下面权限探测 */ }
  }
  const parentDir = path.dirname(bundlePath);
  const W_OK = (fsImpl.constants || fs.constants).W_OK;
  for (const target of [parentDir, bundlePath]) {
    try {
      fsImpl.accessSync(target, W_OK);
    } catch (error) {
      if (error?.code === 'EROFS') {
        return { ok: false, code: 'read-only-volume', reason: mt('应用位于只读磁盘卷上，无法直接替换，请改用手动替换。') };
      }
      return { ok: false, code: 'not-writable', reason: mt('当前用户对应用所在目录没有写入权限，无法一键替换，请改用手动替换。') };
    }
  }
  return { ok: true, bundlePath };
}

/** 递归检查 bundle 内所有符号链接，禁止任何符号链接（含链式链接）指向 bundle 外部。 */
function assertNoEscapingSymlinks(bundlePath, fsImpl = fs) {
  const root = path.resolve(bundlePath);
  let rootReal = root;
  try { rootReal = fsImpl.realpathSync(root); } catch {}
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
  const realPrefix = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
  const inside = (p) => p === root || p.startsWith(rootPrefix) || p === rootReal || p.startsWith(realPrefix);
  const escapeErr = () => Object.assign(new Error(mt('安装包内包含指向应用包外部的符号链接，已拒绝安装。')), { code: 'symlink-escape' });
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    const names = fsImpl.readdirSync(dir);
    for (const name of names) {
      const full = path.join(dir, name);
      const st = fsImpl.lstatSync(full);
      if (st.isSymbolicLink()) {
        const target = fsImpl.readlinkSync(full);
        const resolved = path.isAbsolute(target) ? path.resolve(target) : path.resolve(dir, target);
        if (!inside(resolved)) throw escapeErr();
        try {
          const real = fsImpl.realpathSync(full);
          if (!inside(real)) throw escapeErr();
        } catch (error) {
          if (error?.code === 'symlink-escape') throw error;
          // 悬空符号链接（目标不存在）：词法路径检查已确认落在包内
        }
      } else if (st.isDirectory()) {
        stack.push(full);
      }
    }
  }
}

/** 用 ditto -x -k 解压并检查顶层必须正好只有一个 Bridge.app（非符号链接）且无外部逃逸符号链接。 */
async function extractAndCheckBundle({ zipFile, extractDir, execFileImpl = defaultExecFile, fsImpl = fs }) {
  fsImpl.rmSync(extractDir, { recursive: true, force: true });
  fsImpl.mkdirSync(extractDir, { recursive: true });
  try {
    await execFileImpl('/usr/bin/ditto', ['-x', '-k', zipFile, extractDir]);
  } catch (error) {
    throw Object.assign(new Error(mt('解压安装包失败：{reason}', { reason: String(error?.stderr || error?.message || error).trim().slice(0, 200) })), { code: 'extract-failed' });
  }
  const top = fsImpl.readdirSync(extractDir).filter((n) => n !== '__MACOSX' && n !== '.DS_Store');
  if (top.length !== 1 || top[0] !== 'Bridge.app') {
    throw Object.assign(new Error(mt('安装包内容结构不对（顶层必须仅包含一个 Bridge.app），已拒绝安装。')), { code: 'bad-archive-layout' });
  }
  const appPath = path.join(extractDir, 'Bridge.app');
  const st = fsImpl.lstatSync(appPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw Object.assign(new Error(mt('安装包里的 Bridge.app 不是正常的应用目录，已拒绝安装。')), { code: 'bad-archive-layout' });
  }
  assertNoEscapingSymlinks(appPath, fsImpl);
  return appPath;
}

/**
 * 解析 codesign -d -r- 输出里的 designated requirement。
 * 临时签名（ad-hoc）的 DR 是 cdhash 形式且无 certificate，必须识别并拒绝一键替换。
 */
function parseDesignatedRequirement(output) {
  const text = String(output || '');
  const m = /^\s*designated\s*=>\s*(.+?)\s*$/m.exec(text);
  if (!m || !m[1]) return { ok: false, code: 'no-dr' };
  const dr = m[1].trim();
  if (/\bcdhash\b/i.test(dr) || !/\bcertificate\b/i.test(dr)) {
    return { ok: false, code: 'adhoc-signature', adhoc: true, dr };
  }
  return { ok: true, dr };
}

/** 读 Info.plist 里的 CFBundleIdentifier（通过 macOS 自带 plutil 转 JSON）。 */
async function readBundleIdentifier(bundlePath, { execFileImpl = defaultExecFile } = {}) {
  const plist = path.join(bundlePath, 'Contents', 'Info.plist');
  const { stdout } = await execFileImpl('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist]);
  const parsed = JSON.parse(stdout);
  return typeof parsed?.CFBundleIdentifier === 'string' ? parsed.CFBundleIdentifier.trim() : '';
}

/** 读 bundle 里的版本号（Contents/Resources/version.json）。 */
function readBundleVersion(bundlePath, fsImpl = fs) {
  try {
    const raw = fsImpl.readFileSync(path.join(bundlePath, 'Contents', 'Resources', 'version.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return typeof parsed?.version === 'string' ? parsed.version.trim() : '';
  } catch {
    return '';
  }
}

/**
 * 校验解压出的新 Bridge.app：
 *   1. CFBundleIdentifier 与当前运行应用一致；
 *   2. 新包版本号 = 预期版本且 > 当前版本（禁止降级）；
 *   3. codesign --verify --deep --strict 通过；
 *   4. 当前应用非临时签名（DR 非 cdhash 且含 certificate），且新包通过 codesign -v -R=<DR>；
 *   5. 全部校验通过后再执行 xattr -dr com.apple.quarantine。
 * 任何一项不过返回 { ok: false, code, reason, fallbackManual? }。
 */
async function verifyNewBundle({
  currentBundlePath, newBundlePath, expectedVersion, currentVersion, expectedBundleId = '',
  execFileImpl = defaultExecFile, fsImpl = fs, compare = macUpdate.compareVersions,
}) {
  let curId = expectedBundleId;
  if (!curId) {
    try { curId = await readBundleIdentifier(currentBundlePath, { execFileImpl }); } catch { curId = ''; }
  }
  let newId = '';
  try { newId = await readBundleIdentifier(newBundlePath, { execFileImpl }); } catch { newId = ''; }
  if (!curId || !newId || curId !== newId) {
    return { ok: false, code: 'bundle-id-mismatch', reason: mt('新包的 Bundle Identifier 与当前应用不一致，已拒绝替换。') };
  }

  const newVer = readBundleVersion(newBundlePath, fsImpl);
  if (!newVer || newVer !== expectedVersion) {
    return { ok: false, code: 'version-mismatch', reason: mt('新包里的版本号与预期不一致，已拒绝替换。') };
  }
  if (compare(newVer, currentVersion) <= 0) {
    return { ok: false, code: 'version-downgrade', reason: mt('新包版本不高于当前版本，不允许降级替换。') };
  }

  try {
    await execFileImpl('/usr/bin/codesign', ['--verify', '--deep', '--strict', newBundlePath]);
  } catch {
    return { ok: false, code: 'codesign-verify-failed', reason: mt('新包的签名完整性校验没有通过，已拒绝替换。') };
  }

  let drOut = '';
  try {
    const r = await execFileImpl('/usr/bin/codesign', ['-d', '-r-', currentBundlePath]);
    drOut = (r.stdout || '') + '\n' + (r.stderr || '');
  } catch {
    return { ok: false, code: 'adhoc-signature', fallbackManual: true, reason: mt('无法读取当前应用的签名要求，无法自动校验证书主体，请改用手动替换。') };
  }
  const dr = parseDesignatedRequirement(drOut);
  if (!dr.ok) {
    return { ok: false, code: dr.code, fallbackManual: true, reason: mt('当前应用是临时签名，无法校验签名主体一致性，请改用手动替换。') };
  }

  try {
    await execFileImpl('/usr/bin/codesign', ['-v', `-R=${dr.dr}`, newBundlePath]);
  } catch {
    return { ok: false, code: 'dr-mismatch', reason: mt('新包的签名证书与当前应用不一致，已拒绝替换。') };
  }

  try {
    await execFileImpl('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', newBundlePath]);
  } catch (error) {
    const msg = String(error?.stderr || error?.message || '');
    if (!/No such xattr/i.test(msg)) {
      return { ok: false, code: 'xattr-failed', reason: mt('清除新包隔离属性失败，无法继续替换。') };
    }
  }
  return { ok: true, bundleId: newId, version: newVer, dr: dr.dr };
}

/**
 * 生成脱离主进程的 bash 替换脚本（兼容 macOS bash 3.2，纯 LF 换行）。
 * 动态路径一律通过位置参数传入并加双引号，变量一律 ${VAR} 写法，避免 bash 3.2 吃掉紧跟的全角标点。
 * 参数：$1=旧PID  $2=目标.app  $3=新.app  $4=备份目录  $5=日志文件  $6=旧版本  $7=新版本  $8=就绪标记文件  $9=临时目录
 */
function buildHelperScript() {
  return [
    '#!/bin/bash',
    'set -u',
    '',
    'OLD_PID="${1:-}"',
    'TARGET_APP="${2:-}"',
    'NEW_APP="${3:-}"',
    'BACKUP_DIR="${4:-}"',
    'LOG_FILE="${5:-}"',
    'OLD_VERSION="${6:-}"',
    'NEW_VERSION="${7:-}"',
    'OK_MARKER="${8:-}"',
    'STAGE_DIR="${9:-}"',
    '',
    'mkdir -p "$(dirname "${LOG_FILE}")" 2>/dev/null || true',
    '',
    'log() {',
    '  printf \'[%s] %s\\n\' "$(date \'+%Y-%m-%d %H:%M:%S\')" "$1" >> "${LOG_FILE}" 2>/dev/null || true',
    '}',
    '',
    'log "开始替换更新：从 ${OLD_VERSION} 到 ${NEW_VERSION}（PID=${OLD_PID}）"',
    '',
    'if [ -z "${OLD_PID}" ] || [ -z "${TARGET_APP}" ] || [ -z "${NEW_APP}" ] || [ -z "${BACKUP_DIR}" ]; then',
    '  log "参数不完整，放弃替换"',
    '  exit 1',
    'fi',
    '',
    '# 1. 等待旧进程退出（最多 60 秒）',
    'WAIT_SEC=0',
    'while kill -0 "${OLD_PID}" 2>/dev/null; do',
    '  if [ "${WAIT_SEC}" -ge 60 ]; then',
    '    log "等待旧进程（PID=${OLD_PID}）退出超时（60 秒），放弃替换，保持原状"',
    '    exit 1',
    '  fi',
    '  sleep 1',
    '  WAIT_SEC=$((WAIT_SEC + 1))',
    'done',
    'log "旧进程已退出（等待 ${WAIT_SEC} 秒）"',
    '',
    '# 2. 准备备份路径（位于 userData/update-backup，不在 /Applications）',
    'if ! mkdir -p "${BACKUP_DIR}"; then',
    '  log "创建备份目录失败：${BACKUP_DIR}"',
    '  exit 1',
    'fi',
    'BACKUP_APP="${BACKUP_DIR}/Bridge-${OLD_VERSION}.app"',
    'if [ -e "${BACKUP_APP}" ]; then',
    '  rm -rf "${BACKUP_APP}" || { log "清理同名旧备份失败：${BACKUP_APP}"; exit 1; }',
    'fi',
    '',
    'rollback() {',
    '  local why="$1"',
    '  log "触发自动回滚：${why}"',
    '  if [ -e "${TARGET_APP}" ]; then',
    '    rm -rf "${TARGET_APP}" 2>/dev/null || true',
    '  fi',
    '  if [ -e "${BACKUP_APP}" ]; then',
    '    if mv "${BACKUP_APP}" "${TARGET_APP}"; then',
    '      log "已将备份移回原位：${TARGET_APP}"',
    '      open "${TARGET_APP}" >/dev/null 2>&1 || log "回滚后重新打开旧版失败"',
    '    else',
    '      log "回滚失败：无法将备份移回 ${TARGET_APP}"',
    '    fi',
    '  else',
    '    log "回滚失败：找不到备份 ${BACKUP_APP}"',
    '  fi',
    '  exit 1',
    '}',
    '',
    '# 3. 移走旧版到备份目录',
    'if ! mv "${TARGET_APP}" "${BACKUP_APP}"; then',
    '  log "备份旧版失败：${TARGET_APP} -> ${BACKUP_APP}"',
    '  exit 1',
    'fi',
    'log "已备份旧版到：${BACKUP_APP}"',
    '',
    '# 4. 移入新版到目标路径',
    'if ! mv "${NEW_APP}" "${TARGET_APP}"; then',
    '  rollback "移入新版到目标路径失败"',
    'fi',
    'log "已移入新版到：${TARGET_APP}"',
    '',
    '# 只保留最近一份备份',
    'for item in "${BACKUP_DIR}"/Bridge-*.app; do',
    '  if [ -e "${item}" ] && [ "${item}" != "${BACKUP_APP}" ]; then',
    '    rm -rf "${item}" 2>/dev/null || true',
    '  fi',
    'done',
    '',
    '# 5. 启动新版',
    'if [ -n "${OK_MARKER}" ] && [ -e "${OK_MARKER}" ]; then',
    '  rm -f "${OK_MARKER}" 2>/dev/null || true',
    'fi',
    'if ! open "${TARGET_APP}"; then',
    '  rollback "open 启动新版失败"',
    'fi',
    'log "已调用 open 启动新版，开始 20 秒存活监测"',
    '',
    'cleanup_stage() {',
    '  if [ -n "${STAGE_DIR}" ] && [ -d "${STAGE_DIR}" ]; then',
    '    rm -rf "${STAGE_DIR}" 2>/dev/null || true',
    '  fi',
    '}',
    '',
    'is_new_running() {',
    '  ps -axo command= 2>/dev/null | TARGET_PREFIX="${TARGET_APP}/Contents/MacOS/" awk \'BEGIN { p = ENVIRON["TARGET_PREFIX"] } { sub(/^[ \\t]+/, ""); if (index($0, p) == 1) { found=1; exit } } END { exit !found }\'',
    '}',
    '',
    '# 6. 20 秒内检测崩溃回滚；进程仍在运行（例如停在钥匙串弹窗）绝不回滚',
    'CHECK_SEC=0',
    'GONE_COUNT=0',
    'while [ "${CHECK_SEC}" -lt 20 ]; do',
    '  if [ -n "${OK_MARKER}" ] && [ -f "${OK_MARKER}" ]; then',
    '    log "检测到新版就绪标记，更新成功：${NEW_VERSION}"',
    '    cleanup_stage',
    '    exit 0',
    '  fi',
    '  sleep 1',
    '  CHECK_SEC=$((CHECK_SEC + 1))',
    '  if [ "${CHECK_SEC}" -ge 3 ]; then',
    '    if is_new_running; then',
    '      GONE_COUNT=0',
    '    else',
    '      GONE_COUNT=$((GONE_COUNT + 1))',
    '      if [ "${GONE_COUNT}" -ge 2 ]; then',
    '        if [ -n "${OK_MARKER}" ] && [ -f "${OK_MARKER}" ]; then',
    '          log "检测到新版就绪标记，更新成功：${NEW_VERSION}"',
    '          cleanup_stage',
    '          exit 0',
    '        fi',
    '        rollback "新版启动后 ${CHECK_SEC} 秒内进程已退出（未写入就绪标记）"',
    '      fi',
    '    fi',
    '  fi',
    'done',
    '',
    'if [ -n "${OK_MARKER}" ] && [ -f "${OK_MARKER}" ]; then',
    '  log "检测到新版就绪标记，更新成功：${NEW_VERSION}"',
    'else',
    '  log "20 秒内未见就绪标记，但新版进程仍在运行（可能在等待系统弹窗），不回滚"',
    'fi',
    'cleanup_stage',
    'exit 0',
    '',
  ].join('\n');
}

const noopFlow = () => ({
  poll: async () => null,
  trayItem: () => null,
  open: async () => ({ ok: false }),
  checkNow: async () => ({ ok: false }),
  registerIpc: () => false,
  onStartup: () => ({ updated: false }),
});

/**
 * 创建 macOS 一键更新流程（接口与 mac-update.cjs 的 createFlow 一致，另增 onStartup）。
 */
function createFlow({
  app, dialog, shell: electronShell, state, record, version, base,
  fetchImpl = globalThis.fetch,
  execFileImpl = defaultExecFile,
  spawnImpl = defaultSpawnDetached,
  fsImpl = fs,
  onQuit = null,
  onChange = () => {},
  onUpdated = null,
  log = () => {},
  platform = process.platform,
  arch = process.arch,
  pid = process.pid,
  githubRepo = undefined,
  sourceConfigPath = SOURCE_CONFIG_PATH,
  bundlePath = undefined,
  expectedBundleId = '',
  isReadOnlyVolume = null,
  setState = null,
}) {
  if (!shell.isMac(platform)) return noopFlow();

  const name = shell.appName(platform);
  const resolvedRepo = () => (githubRepo !== undefined ? (GITHUB_REPO_RE.test(String(githubRepo || '').trim()) ? String(githubRepo).trim() : '') : readUpdateSource(sourceConfigPath, fsImpl));
  const errText = (error) => macUpdate.redact(error?.message || error, base());
  const box = (opts) => dialog.showMessageBox({ type: 'info', noLink: true, ...opts });
  const failBox = (message, detail) => box({ type: 'error', message, detail, buttons: [mt('好')] });

  const userDataDir = () => { try { return app.getPath('userData') || ''; } catch { return ''; } };
  const tempDir = () => { try { return app.getPath('temp') || ''; } catch { return ''; } };
  const currentBundle = () => (bundlePath !== undefined ? bundlePath : findCurrentAppBundle((() => { try { return app.getPath('exe') || ''; } catch { return ''; } })()));

  function appendUpdateLog(line) {
    const ud = userDataDir();
    if (!ud) return;
    try {
      const logFile = path.join(ud, 'logs', 'update.log');
      fsImpl.mkdirSync(path.dirname(logFile), { recursive: true });
      fsImpl.appendFileSync(logFile, `[${new Date().toISOString()}] ${macUpdate.redact(line, base())}\n`, 'utf8');
    } catch { /* 写日志失败不阻断更新 */ }
  }

  const fetchServerJson = macUpdate.httpJson({ base, fetchImpl });
  const look = () => {
    const repo = resolvedRepo();
    const hasServer = Boolean(base());
    return lookupCombined({
      githubRepo: repo,
      fetchServerJson: (hasServer || !repo) ? fetchServerJson : null,
      current: version(),
      arch,
      fetchImpl,
      log: (m) => log(macUpdate.redact(m, base())),
    });
  };

  const stale = (release) => !release || macUpdate.compareVersions(release.version, version()) <= 0;
  const pending = () => {
    const st = state() || {};
    return st.state === 'manual' && !stale(st.release) ? st.release : null;
  };

  let phase = 'idle';   // 'idle' | 'checking' | 'prompting' | 'downloading' | 'verifying' | 'launching'
  const isBusy = () => phase !== 'idle';
  const setPhase = (next) => {
    phase = next;
    onChange();
  };

  async function poll() {
    if (isBusy()) return state();
    try {
      return await record(async () => macUpdate.toCheck(await look()), { quiet: false });
    } catch (error) {
      throw new Error(errText(error));
    }
  }

  function trayItem() {
    const release = pending();
    if (!release) return null;
    if (phase === 'downloading') {
      return { id: ITEM_ID, icon: 'download', label: mt('正在下载 {name} {version}…', { name, version: release.version }), sub: mt('下载完成后将自动校验并重启替换'), disabled: true };
    }
    if (phase === 'verifying') {
      return { id: ITEM_ID, icon: 'download', label: mt('正在校验 {name} {version}…', { name, version: release.version }), sub: mt('正在校验签名与完整性，请稍候'), disabled: true };
    }
    if (phase === 'launching') {
      return { id: ITEM_ID, icon: 'download', label: mt('正在重启更新 {name} {version}…', { name, version: release.version }), sub: mt('即将退出并替换为新版'), disabled: true };
    }
    return {
      id: ITEM_ID,
      icon: 'download',
      label: mt('{name} {version} 可更新', { name, version: release.version }),
      sub: release.sha256 ? mt('点击一键更新并重启') : mt('点击查看更新说明并手动替换'),
      disabled: phase !== 'idle',
    };
  }

  const sourceLabel = (release) => (release?.source === 'github' ? mt('GitHub') : mt('服务器'));
  const replaceSteps = () => mt('下载完成后，请先退出 {name}，再把新的 Bridge.app 拖进“应用程序”文件夹，选择“替换”覆盖旧版。', { name });

  /** 退回旧手动流程并说明原因。 */
  async function fallbackToManual(release, reason, origin) {
    setPhase('prompting');
    try {
      const downloadable = Boolean(release.downloadUrl || (release.downloadPath && origin));
      const buttons = downloadable ? [mt('下载新版'), mt('稍后')] : [mt('好')];
      const r = await box({
        message: mt('{name} {version} 需要手动更新', { name, version: release.version }),
        detail: `${reason}\n\n${downloadable ? replaceSteps() : mt('当前没有可直接下载的安装包。')}`,
        buttons, defaultId: 0, cancelId: buttons.length - 1,
      });
      if (!downloadable || r.response !== 0) return { ok: true, manual: true, started: false, reason };
      if (release.downloadUrl) {
        try {
          await electronShell.openExternal(release.downloadUrl);
          return { ok: true, manual: true, started: true, reason };
        } catch (error) {
          const text = errText(error);
          log('[update] 打开下载地址失败：' + text);
          await failBox(mt('下载没有成功'), text);
          return { ok: false, manual: true, error: text };
        }
      }
      const now = base();
      if (!now || now !== origin) {
        const text = !now ? mt('现在没有连接服务器。连上以后再从菜单栏点这条更新提示。') : mt('连接的服务器已经换了。请在应用菜单里重新“检查更新…”，再下载新服务器提供的版本。');
        await failBox(mt('下载没有成功'), text);
        return { ok: false, manual: true, error: !now ? 'not-connected' : 'server-changed' };
      }
      setPhase('downloading');
      try {
        const { file, verified } = await macUpdate.downloadFile({
          fetchImpl,
          url: now + release.downloadPath,
          dir: app.getPath('downloads'),
          name: release.fileName || `Bridge-${release.version}.zip`,
          sha256: release.sha256 || '',
        });
        electronShell.showItemInFolder(file);
        const quitBtns = onQuit ? [mt('退出 {name}', { name }), mt('好')] : [mt('好')];
        const steps = mt('新版已在访达中显示。请先退出 {name}，再把新的 Bridge.app 拖进“应用程序”文件夹，选择“替换”覆盖旧版。', { name });
        const done = await box({
          message: mt('{name} {version} 已下载', { name, version: release.version }),
          detail: verified ? steps : steps + '\n\n' + mt('服务器没有提供校验码，这个文件没有经过完整性校验。'),
          buttons: quitBtns, defaultId: quitBtns.length - 1, cancelId: quitBtns.length - 1,
        });
        if (onQuit && done.response === 0) onQuit();
        return { ok: true, manual: true, file, verified };
      } catch (error) {
        const text = errText(error);
        log('[update] 下载新版失败：' + text);
        await failBox(mt('下载没有成功'), text);
        return { ok: false, manual: true, error: text };
      }
    } finally {
      setPhase('idle');
    }
  }

  /** 下载到临时目录、解压校验、启动脱离进程的辅助脚本并退出主进程。 */
  async function performSelfUpdate(release, origin, targetBundlePath) {
    const curVer = version();
    const stageDir = path.join(tempDir(), `bridge-update-${release.version}`);
    const extractDir = path.join(stageDir, 'extracted');
    const ud = userDataDir();
    const backupDir = path.join(ud, 'update-backup');
    const logFile = path.join(ud, 'logs', 'update.log');
    const okMarker = path.join(ud, `${OK_MARKER_PREFIX}${release.version}`);
    const pendingPath = path.join(ud, PENDING_FILE);

    const downloadUrl = release.downloadUrl || (origin + release.downloadPath);
    const fileName = release.fileName || `Bridge-${release.version}.zip`;

    setPhase('downloading');
    appendUpdateLog(`开始下载 ${release.version}（来源：${release.source || 'server'}）`);
    let zipFile;
    try {
      fsImpl.rmSync(stageDir, { recursive: true, force: true });
      fsImpl.mkdirSync(stageDir, { recursive: true });
      const dl = await macUpdate.downloadFile({
        fetchImpl,
        url: downloadUrl,
        dir: stageDir,
        name: fileName,
        sha256: release.sha256,
      });
      zipFile = dl.file;
      appendUpdateLog(`下载并校验 sha256 通过：${path.basename(zipFile)}`);
    } catch (error) {
      const text = errText(error);
      log('[update] 下载或校验失败：' + text);
      appendUpdateLog('下载或校验失败：' + text);
      fsImpl.rmSync(stageDir, { recursive: true, force: true });
      setPhase('idle');
      await failBox(mt('更新没有成功'), text);
      return { ok: false, error: text };
    }

    setPhase('verifying');
    let newBundlePath;
    try {
      newBundlePath = await extractAndCheckBundle({ zipFile, extractDir, execFileImpl, fsImpl });
      const verified = await verifyNewBundle({
        currentBundlePath: targetBundlePath,
        newBundlePath,
        expectedVersion: release.version,
        currentVersion: curVer,
        expectedBundleId,
        execFileImpl,
        fsImpl,
      });
      if (!verified.ok) {
        appendUpdateLog(`校验未通过（${verified.code}）：${verified.reason}`);
        fsImpl.rmSync(stageDir, { recursive: true, force: true });
        setPhase('idle');
        if (verified.fallbackManual) {
          return fallbackToManual(release, verified.reason, origin);
        }
        log('[update] 新包校验未通过：' + verified.reason);
        await failBox(mt('更新校验未通过'), verified.reason);
        return { ok: false, code: verified.code, error: verified.reason };
      }
      appendUpdateLog(`新包校验通过：${verified.bundleId} ${verified.version}`);
    } catch (error) {
      const text = errText(error);
      log('[update] 解压或校验失败：' + text);
      appendUpdateLog('解压或校验失败：' + text);
      fsImpl.rmSync(stageDir, { recursive: true, force: true });
      setPhase('idle');
      await failBox(mt('更新校验未通过'), text);
      return { ok: false, code: error?.code || 'verify-error', error: text };
    }

    setPhase('launching');
    try {
      const scriptPath = path.join(stageDir, 'apply-update.sh');
      fsImpl.writeFileSync(scriptPath, buildHelperScript(), { encoding: 'utf8', mode: 0o700 });
      fsImpl.mkdirSync(ud, { recursive: true });
      fsImpl.writeFileSync(pendingPath, JSON.stringify({ from: curVer, to: release.version, source: release.source || 'server', at: Date.now() }), 'utf8');
      appendUpdateLog(`启动替换脚本，目标：${targetBundlePath}`);
      const safeOldVer = String(curVer || 'old').replace(/[^A-Za-z0-9._-]/g, '_') || 'old';
      spawnImpl('/bin/bash', [
        scriptPath,
        String(pid),
        targetBundlePath,
        newBundlePath,
        backupDir,
        logFile,
        safeOldVer,
        release.version,
        okMarker,
        stageDir,
      ]);
      if (typeof onQuit === 'function') await onQuit();
      return { ok: true, launching: true, version: release.version, scriptPath };
    } catch (error) {
      const text = errText(error);
      log('[update] 启动替换脚本失败：' + text);
      appendUpdateLog('启动替换脚本失败：' + text);
      try { fsImpl.rmSync(pendingPath, { force: true }); } catch {}
      setPhase('idle');
      await failBox(mt('启动更新替换失败'), text);
      return { ok: false, error: text };
    }
  }

  async function open() {
    if (isBusy()) return { ok: true, busy: true };
    const release = pending();
    if (!release) return checkNow();

    const origin = base();
    const isServerDownload = !release.downloadUrl && Boolean(release.downloadPath);
    if (!release.downloadUrl && !(release.downloadPath && origin)) {
      return fallbackToManual(release, mt('当前没有可直接下载的安装包。'), origin);
    }

    // 1. 缺少 sha256 不能一键替换，退回手动流程并说明原因
    if (!release.sha256) {
      return fallbackToManual(release, mt('该版本缺少完整性校验码（sha256），无法一键替换，请改用手动替换。'), origin);
    }

    // 2. 目标 bundle 判定（AppTranslocation / 只读卷 / 不可写 / 非 .app）：退回手动流程并说明原因
    const targetCheck = checkTargetBundle({ bundlePath: currentBundle(), fsImpl, isReadOnlyVolume });
    if (!targetCheck.ok) {
      return fallbackToManual(release, targetCheck.reason, origin);
    }

    // 3. 确认弹窗（当前版本 → 新版本、来源、说明会退出并自动重开、中断正在进行的终端与设备操作）
    setPhase('prompting');
    let proceed = false;
    try {
      const r = await box({
        message: mt('更新 {name} Mac 客户端到 {version}？', { name, version: release.version }),
        detail: mt('当前版本：{current} → 新版本：{version}（来源：{source}）', {
          current: version(), version: release.version, source: sourceLabel(release),
        }) + '\n\n' + mt('{name} 会退出并自动重新打开，正在进行的终端和设备操作会中断。', { name }),
        buttons: [mt('更新并重启'), mt('稍后')],
        defaultId: 0,
        cancelId: 1,
      });
      if (r.response !== 0) return { ok: true, started: false };

      if (isServerDownload) {
        const now = base();
        if (!now) {
          await failBox(mt('下载没有成功'), mt('现在没有连接服务器。连上以后再从菜单栏点这条更新提示。'));
          return { ok: false, error: 'not-connected' };
        }
        if (now !== origin) {
          await failBox(mt('下载没有成功'), mt('连接的服务器已经换了。请在应用菜单里重新“检查更新…”，再下载新服务器提供的版本。'));
          return { ok: false, error: 'server-changed' };
        }
      }
      proceed = true;
    } finally {
      if (!proceed && phase === 'prompting') setPhase('idle');
    }

    return performSelfUpdate(release, isServerDownload ? base() : origin, targetCheck.bundlePath);
  }

  async function checkNow() {
    if (isBusy()) return { ok: true, busy: true };
    setPhase('checking');
    let result;
    try {
      result = await look();
    } catch (error) {
      const text = errText(error);
      log('[update] 检查更新失败：' + text);
      setPhase('prompting');
      try { await failBox(mt('检查更新失败'), text); } finally { setPhase('idle'); }
      return { ok: false, error: text };
    }
    if (result.status === 'available') {
      try {
        await record(async () => macUpdate.toCheck(result), { quiet: true });
      } finally {
        setPhase('idle');
      }
      return open();
    }
    setPhase('prompting');
    try {
      await box(result.status === 'latest'
        ? { message: mt('当前版本 {version} 已是最新版', { version: result.current }), detail: mt('有新版时会在菜单栏通知你。'), buttons: [mt('好')] }
        : { message: mt('没能确认有没有新版'), detail: mt('暂时没有查到适用于这台 Mac 的新版信息。请稍后再试，或向提供 Bridge 的人确认。'), buttons: [mt('好')] });
    } finally {
      setPhase('idle');
    }
    return { ok: true, status: result.status };
  }

  /**
   * 新版启动后执行：
   *   1. 在 userData 下写入 update-ok-<当前版本> 标记文件（通知辅助脚本新版启动成功，不触发崩溃回滚）；
   *   2. 读取 update-pending.json，若已从 X 升到 Y，发一条「已更新到 Y」的系统通知。
   */
  function onStartup() {
    const ud = userDataDir();
    const curVer = version();
    if (!ud || !curVer) return { updated: false };
    try {
      fsImpl.mkdirSync(ud, { recursive: true });
      fsImpl.writeFileSync(path.join(ud, `${OK_MARKER_PREFIX}${curVer}`), String(Date.now()), 'utf8');
      for (const f of fsImpl.readdirSync(ud)) {
        if (f.startsWith(OK_MARKER_PREFIX) && f !== `${OK_MARKER_PREFIX}${curVer}`) {
          try { fsImpl.rmSync(path.join(ud, f), { force: true }); } catch {}
        }
      }
    } catch (error) {
      log('[update] 写启动就绪标记失败：' + errText(error));
    }
    const pendingPath = path.join(ud, PENDING_FILE);
    let info = null;
    try {
      if (fsImpl.existsSync(pendingPath)) {
        info = JSON.parse(fsImpl.readFileSync(pendingPath, 'utf8'));
        fsImpl.rmSync(pendingPath, { force: true });
      }
    } catch { info = null; }
    if (!info || typeof info.from !== 'string' || typeof info.to !== 'string') return { updated: false };
    if (info.to === curVer || macUpdate.compareVersions(curVer, info.from) > 0) {
      appendUpdateLog(`新版已启动确认：${info.from} -> ${curVer}`);
      if (typeof setState === 'function') {
        try { setState({ state: 'none', current: curVer }); } catch {}
      }
      if (typeof onUpdated === 'function') {
        try {
          onUpdated({
            title: mt('{name} 已更新到 {version}', { name, version: curVer }),
            body: mt('已从 {from} 更新到 {to}。', { from: info.from, to: curVer }),
            from: info.from,
            to: curVer,
          });
        } catch (error) { log('[update] 更新完成通知失败：' + errText(error)); }
      }
      return { updated: true, from: info.from, to: curVer };
    }
    appendUpdateLog(`启动后仍为旧版 ${curVer}（期望 ${info.to}），可能已自动回滚`);
    return { updated: false, rolledBack: true, from: info.from, to: info.to };
  }

  function registerIpc(ipcMain) {
    ipcMain.handle('mac-update:check', () => checkNow());
    return true;
  }

  return { poll, trayItem, open, checkNow, registerIpc, onStartup };
}

module.exports = {
  ITEM_ID,
  SOURCE_CONFIG_PATH,
  PENDING_FILE,
  OK_MARKER_PREFIX,
  readUpdateSource,
  parseGithubReleases,
  lookupGithub,
  lookupCombined,
  findCurrentAppBundle,
  checkTargetBundle,
  assertNoEscapingSymlinks,
  extractAndCheckBundle,
  parseDesignatedRequirement,
  readBundleIdentifier,
  readBundleVersion,
  verifyNewBundle,
  buildHelperScript,
  createFlow,
};
