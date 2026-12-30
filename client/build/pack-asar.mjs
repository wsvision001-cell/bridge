// 零外部依赖的 Electron ASAR 归档打包器（兼容 Electron 42+ Chromium Pickle 头与 integrity 清单）：
//   node build/pack-asar.mjs --src <desktopDir> --out <resources/app.asar>
//
// 默认排除：*.test.cjs、*.bak、*.bak-*、*.pdb、*.obj、native/（C 源码目录）
// 默认解包到 <out>.unpacked/：*.node（原生 DLL 需真实磁盘路径供 LoadLibrary 加载）、process-tree-watchdog.cjs（供外部 node.exe 子进程执行）

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const BLOCK_SIZE = 4 * 1024 * 1024;

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function fileIntegrity(buf) {
  const blocks = [];
  for (let off = 0; off < buf.length; off += BLOCK_SIZE) {
    blocks.push(sha256Hex(buf.subarray(off, Math.min(buf.length, off + BLOCK_SIZE))));
  }
  return {
    algorithm: 'SHA256',
    hash: sha256Hex(buf),
    blockSize: BLOCK_SIZE,
    blocks,
  };
}

export function defaultShouldExclude(relPosix, isDir) {
  const base = path.posix.basename(relPosix);
  if (isDir) {
    return base === 'native' || base === '.git' || base === 'node_modules';
  }
  if (/\.test\.[cm]?js$/i.test(base)) return true;
  if (/\.bak(?:-.*)?$/i.test(base)) return true;
  if (/\.(?:pdb|obj|exp|lib)$/i.test(base)) return true;
  return false;
}

export function defaultShouldUnpack(relPosix) {
  const base = path.posix.basename(relPosix);
  if (/\.node$/i.test(base)) return true;
  if (base === 'process-tree-watchdog.cjs') return true;
  // 本地页字体与样式放在 app.asar.unpacked：既让沙箱渲染器通过真实磁盘 file:// 零隐患载入字体，又让公开版素材闸门可直接扫描
  if (relPosix === 'visuals' || relPosix.startsWith('visuals/')) return true;
  return false;
}

/**
 * 将 srcDir 打包为 Electron .asar 文件，并将命中 shouldUnpack 的文件写入 `<outFile>.unpacked/`。
 */
export function packAsar({
  srcDir,
  outFile,
  shouldExclude = defaultShouldExclude,
  shouldUnpack = defaultShouldUnpack,
} = {}) {
  if (!srcDir || !outFile) throw new Error('packAsar requires srcDir and outFile');
  const absSrc = path.resolve(srcDir);
  const absOut = path.resolve(outFile);
  const unpackedRoot = `${absOut}.unpacked`;

  const chunks = [];
  const unpackedFiles = [];
  let currentOffset = 0n;
  let packedCount = 0;
  let unpackedCount = 0;

  function walkDir(absDir, relPrefix) {
    const entries = fs.readdirSync(absDir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const filesObj = {};

    for (const entry of entries) {
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const fullPath = path.join(absDir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (shouldExclude(relPosix, true)) continue;
        const sub = walkDir(fullPath, relPosix);
        filesObj[entry.name] = { files: sub };
      } else if (entry.isFile()) {
        if (shouldExclude(relPosix, false)) continue;
        const buf = fs.readFileSync(fullPath);
        if (shouldUnpack(relPosix)) {
          filesObj[entry.name] = {
            size: buf.length,
            unpacked: true,
            integrity: fileIntegrity(buf),
          };
          unpackedFiles.push({ relPosix, buf });
          unpackedCount++;
        } else {
          filesObj[entry.name] = {
            size: buf.length,
            offset: String(currentOffset),
            integrity: fileIntegrity(buf),
          };
          chunks.push(buf);
          currentOffset += BigInt(buf.length);
          packedCount++;
        }
      }
    }
    return filesObj;
  }

  const rootTree = { files: walkDir(absSrc, '') };
  const jsonBuf = Buffer.from(JSON.stringify(rootTree), 'utf8');
  const alignedJsonLen = (jsonBuf.length + 3) & ~3;
  const headerBuf = Buffer.alloc(16 + alignedJsonLen, 0);
  // Chromium base::Pickle 双头结构：
  //   [0..3]   sizePickle.payloadSize = 4
  //   [4..7]   headerPickle 总字节长 = 8 + alignedJsonLen
  //   [8..11]  headerPickle.payloadSize = 4 + alignedJsonLen
  //   [12..15] UTF-8 JSON 原始字节长
  headerBuf.writeUInt32LE(4, 0);
  headerBuf.writeUInt32LE(8 + alignedJsonLen, 4);
  headerBuf.writeUInt32LE(4 + alignedJsonLen, 8);
  headerBuf.writeUInt32LE(jsonBuf.length, 12);
  jsonBuf.copy(headerBuf, 16);

  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  if (fs.existsSync(unpackedRoot)) {
    fs.rmSync(unpackedRoot, { recursive: true, force: true });
  }

  const fd = fs.openSync(absOut, 'w');
  try {
    fs.writeSync(fd, headerBuf);
    for (const chunk of chunks) {
      if (chunk.length > 0) fs.writeSync(fd, chunk);
    }
  } finally {
    fs.closeSync(fd);
  }

  for (const item of unpackedFiles) {
    const dest = path.join(unpackedRoot, ...item.relPosix.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, item.buf);
  }

  const totalBytes = fs.statSync(absOut).size;
  return {
    outFile: absOut,
    unpackedRoot: unpackedCount > 0 ? unpackedRoot : '',
    packedCount,
    unpackedCount,
    totalBytes,
  };
}

/** 读取并校验 .asar 头部与指定内部文件（供单测与构建自检使用） */
export function readAsarHeader(asarFile) {
  const buf = fs.readFileSync(asarFile);
  if (buf.length < 16) throw new Error('asar file too short');
  const sizePayload = buf.readUInt32LE(0);
  const headerPickleLen = buf.readUInt32LE(4);
  const headerPayloadLen = buf.readUInt32LE(8);
  const jsonLen = buf.readUInt32LE(12);
  if (sizePayload !== 4 || headerPickleLen !== headerPayloadLen + 4) {
    throw new Error('invalid asar pickle framing');
  }
  const baseOffset = 8 + headerPickleLen;
  const header = JSON.parse(buf.subarray(16, 16 + jsonLen).toString('utf8'));
  return { header, baseOffset, raw: buf };
}

function parseCliArgs(argv) {
  let srcDir = '';
  let outFile = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--src' && argv[i + 1]) srcDir = argv[++i];
    else if (argv[i] === '--out' && argv[i + 1]) outFile = argv[++i];
  }
  return { srcDir, outFile };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { srcDir, outFile } = parseCliArgs(process.argv.slice(2));
  if (!srcDir || !outFile) {
    console.error('用法: node build/pack-asar.mjs --src <desktopDir> --out <app.asar>');
    process.exit(1);
  }
  const res = packAsar({ srcDir, outFile });
  const mb = (res.totalBytes / (1024 * 1024)).toFixed(2);
  console.log(`  app.asar 打包完成：归档 ${res.packedCount} 个文件（${mb} MB），解包 ${res.unpackedCount} 个文件`);
}
