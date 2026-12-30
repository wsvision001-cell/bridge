'use strict';

// Windows 系统剪贴板里的「文件」（CF_HDROP + Preferred DropEffect）。
//
// Electron 的 clipboard 只有 text/html/image/rtf/bookmark，writeBuffer 走的是
// RegisterClipboardFormat(名字)——CF_HDROP 是编号 15 的标准格式、没有名字，写不进去。
// 所以借 PowerShell + System.Windows.Forms.DataObject：SetFileDropList 出 CF_HDROP（连带
// FileName/FileNameW 自动转换格式），「Preferred DropEffect」告诉 Explorer 这是剪切还是复制，
// SetDataObject(…, copy=true) 走 OleFlushClipboard，进程退出后数据仍留在剪贴板上。
//
// 数据一律 base64(UTF-8 JSON) 进出：路径经 stdin 喂进去（命令行 32K 上限装不下百来个长路径），
// 结果经 stdout 回来（控制台代码页会把中文路径弄乱，base64 只剩 ASCII）。

const { spawn } = require('child_process');
const { t } = require('./i18n.cjs');
const { loadWin32Native } = require('./win32-native.cjs');

const DROPEFFECT_COPY = 1;
const DROPEFFECT_MOVE = 2;
const DROPEFFECT_LINK = 4;

const WRITE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms',
  '$raw = [Console]::In.ReadToEnd()',
  '$data = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($raw.Trim())) | ConvertFrom-Json',
  '$list = New-Object System.Collections.Specialized.StringCollection',
  'foreach ($p in @($data.paths)) { [void]$list.Add([string]$p) }',
  '$obj = New-Object System.Windows.Forms.DataObject',
  '$obj.SetFileDropList($list)',
  // Explorer 自己复制时写的是 COPY|LINK(5)，剪切写 MOVE(2)——照抄，粘贴端（微信/Explorer）都认。
  `$effect = if ($data.cut) { ${DROPEFFECT_MOVE} } else { ${DROPEFFECT_COPY | DROPEFFECT_LINK} }`,
  '$obj.SetData(\'Preferred DropEffect\', (New-Object System.IO.MemoryStream (,[byte[]]@($effect, 0, 0, 0))))',
  // 剪贴板被别的进程短暂占用时自带重试：10 次 × 50ms。
  '[System.Windows.Forms.Clipboard]::SetDataObject($obj, $true, 10, 50)',
  "[Console]::Out.Write('ok')",
].join('\n');

const READ_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms',
  '$obj = [System.Windows.Forms.Clipboard]::GetDataObject()',
  '$paths = @()',
  '$effect = 0',
  'if ($obj -and $obj.GetDataPresent([System.Windows.Forms.DataFormats]::FileDrop)) { $paths = @($obj.GetData([System.Windows.Forms.DataFormats]::FileDrop)) }',
  "if ($obj -and $obj.GetDataPresent('Preferred DropEffect')) {",
  "  $s = $obj.GetData('Preferred DropEffect')",
  '  if ($s -is [System.IO.MemoryStream]) { $b = $s.ToArray(); if ($b.Length -ge 4) { $effect = [BitConverter]::ToInt32($b, 0) } }',
  '}',
  '$json = ConvertTo-Json -Compress -InputObject @{ paths = [string[]]$paths; effect = $effect }',
  '[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))',
].join('\n');

const encodeCommand = (script) => Buffer.from(script, 'utf16le').toString('base64');
const encodePayload = (value) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');

function decodeReadResult(stdout) {
  const text = Buffer.from(String(stdout || '').trim(), 'base64').toString('utf8');
  const parsed = JSON.parse(text);
  const raw = parsed?.paths;
  const paths = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter((p) => typeof p === 'string' && p);
  const effect = Number(parsed?.effect) || 0;
  // 只有 MOVE 位、没有 COPY 位才算剪切（Explorer 复制＝5，剪切＝2）。
  const cut = Boolean(effect & DROPEFFECT_MOVE) && !(effect & DROPEFFECT_COPY);
  return { paths, cut };
}

const samePathSet = (a, b) => {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const norm = (p) => String(p).replace(/[\\/]+$/, '').toLowerCase();
  const set = new Set(a.map(norm));
  return b.every((p) => set.has(norm(p)));
};

function runPowerShell(script, stdinText = '', timeoutMs = 15_000) {
  return new Promise((resolve) => {
    let stdout = '', stderr = '', settled = false;
    const done = (result) => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    let child;
    try {
      child = spawn('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodeCommand(script)],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) { resolve({ ok: false, error: error.message }); return; }
    // 超时必须收尸：卡在剪贴板锁上的 powershell 不能留成僵尸进程。
    const timer = setTimeout(() => { try { child.kill(); } catch {} done({ ok: false, error: 'timeout' }); }, timeoutMs);
    child.stdout.on('data', (chunk) => { if (stdout.length < 4_000_000) stdout += chunk; });
    child.stderr.on('data', (chunk) => { if (stderr.length < 8_192) stderr += chunk; });
    child.on('error', (error) => done({ ok: false, error: error.message }));
    child.on('close', (code) => done({ ok: code === 0, code, stdout: stdout.trim(), error: code === 0 ? '' : (stderr.trim().split(/\r?\n/)[0] || `powershell exit ${code}`) }));
    child.stdin.on('error', () => {});
    child.stdin.end(stdinText);
  });
}

// 连续按 Ctrl+C 只让最后一次落地：前一个 powershell 还在跑时后来的请求排队，队里只留最新的。
// 默认优先走 win32-native.node 原生 CF_HDROP（亚毫秒、零子进程）；显式注入自定义 run（单测替身）或原生件缺席时走 PowerShell。
function createFileClipboard(opts = {}) {
  const customRun = typeof opts.run === 'function';
  const run = customRun ? opts.run : runPowerShell;
  const platform = opts.platform || process.platform;
  const nativeAddon = opts.native !== undefined
    ? opts.native
    : (!customRun && platform === 'win32' ? loadWin32Native() : null);

  let lastWritten = null;       // { paths, cut }：本进程最后一次写进去的文件清单，粘贴时判断「是不是我们自己那份」
  let writing = null;
  let queued = null;

  async function doWrite(paths, cut) {
    if (nativeAddon && typeof nativeAddon.clipboardWriteFiles === 'function') {
      nativeAddon.clipboardWriteFiles(paths, Boolean(cut));
      lastWritten = { paths: [...paths], cut };
      return { ok: true, count: paths.length, cut };
    }
    const r = await run(WRITE_SCRIPT, encodePayload({ paths, cut }));
    if (!r.ok) throw new Error(r.error || t('写入系统剪贴板失败'));
    lastWritten = { paths: [...paths], cut };
    return { ok: true, count: paths.length, cut };
  }

  function write(paths, { cut = false } = {}) {
    if (platform !== 'win32') return Promise.resolve({ ok: false, error: 'unsupported platform' });
    const list = [...new Set((paths || []).filter((p) => typeof p === 'string' && p))];
    if (!list.length) return Promise.resolve({ ok: false, error: 'no paths' });
    if (!writing) {
      writing = doWrite(list, Boolean(cut)).finally(() => { writing = null; });
      return writing;
    }
    if (queued) queued.resolve({ ok: false, superseded: true });
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    queued = { list, cut: Boolean(cut), resolve };
    writing.catch(() => {}).finally(() => {
      const next = queued; queued = null;
      if (next) next.resolve(write(next.list, { cut: next.cut }).catch((error) => ({ ok: false, error: error.message })));
    });
    return promise;
  }

  async function read() {
    if (platform !== 'win32') return { paths: [], cut: false, ours: false };
    if (writing) await writing.catch(() => {});
    if (nativeAddon && typeof nativeAddon.clipboardReadFiles === 'function') {
      const res = nativeAddon.clipboardReadFiles();
      const paths = (Array.isArray(res?.paths) ? res.paths : []).filter((p) => typeof p === 'string' && p);
      const cut = Boolean(res?.cut);
      return { paths, cut, ours: Boolean(lastWritten && samePathSet(lastWritten.paths, paths)) };
    }
    const r = await run(READ_SCRIPT, '');
    if (!r.ok) throw new Error(r.error || t('读取系统剪贴板失败'));
    const { paths, cut } = decodeReadResult(r.stdout);
    return { paths, cut, ours: Boolean(lastWritten && samePathSet(lastWritten.paths, paths)) };
  }

  return { write, read, get lastWritten() { return lastWritten; } };
}

module.exports = { createFileClipboard, decodeReadResult, samePathSet, WRITE_SCRIPT, READ_SCRIPT };
