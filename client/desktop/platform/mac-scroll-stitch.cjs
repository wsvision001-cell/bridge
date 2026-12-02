'use strict';

// macOS 滚动长截图拼接算法（纯 JS、无 Electron / 原生依赖，便于单测）：
//   · 输入同宽 BGRA 帧（nativeImage.toBitmap() 产出，stride = width * 4）；
//   · 自动识别固定顶栏 / 底栏（相邻帧上下完全不变的行带，剔除尾部纯空白误判）：
//     顶栏仅在长图开头保留一次，底栏仅在结尾保留一次，中间位移匹配只在可滚动区内进行；
//   · 粗精两级行采样匹配（忽略右侧滚动条区域），计算最佳竖直位移与置信度：
//     - 画面未变（delta = 0）→ unchanged，丢弃；
//     - 向上回滚（delta < 0）→ reversed，忽略且不移动基准帧；
//     - 匹配失败 / 置信度低 / 纯色歧义 → low-confidence 丢弃该帧等待下一帧，连续多次失配或检出明显横向偏移 → 提示停止；
//   · 受物理高度上限（默认 20000px）与总像素上限（默认 40M px ≈ 160MB）双重限制，触顶截断并通知结束。

const DEFAULT_MAX_HEIGHT = 20000;
const DEFAULT_MAX_PIXELS = 40_000_000;
const SAMPLE_COLS = 48;
const STATIC_ROW_MAD = 2.0;
const IDENTICAL_FRAME_MAD = 1.5;
const MAX_MATCH_MAD = 8.0;
const ROW_MATCH_TOL = 12.0;
const MIN_MATCH_RATIO = 0.78;
const MIN_SCROLL_BAND_H = 32;
const MAX_STATIC_RATIO = 0.42;
const DEFAULT_MAX_CONSECUTIVE_MISMATCH = 5;

function effectiveMaxHeight(width, maxHeight = DEFAULT_MAX_HEIGHT, maxPixels = DEFAULT_MAX_PIXELS) {
  const w = Math.max(1, Math.floor(Number(width) || 1));
  const byHeight = Math.max(1, Math.floor(Number(maxHeight) || DEFAULT_MAX_HEIGHT));
  const byPixels = Math.max(1, Math.floor((Number(maxPixels) || DEFAULT_MAX_PIXELS) / w));
  return Math.min(byHeight, byPixels);
}

/** 计算每一行的 BGR 采样签名与行内纹理度（自动避开右侧滚动条区域）。 */
function extractSignature(frame) {
  const { width, height, data } = frame;
  const marginR = width >= 160 ? Math.min(36, Math.floor(width * 0.05)) : 0;
  const marginL = width >= 160 ? Math.min(8, Math.floor(width * 0.01)) : 0;
  const innerW = Math.max(1, width - marginL - marginR);
  const sampleCount = Math.min(SAMPLE_COLS, innerW);
  const cols = new Int32Array(sampleCount);
  if (sampleCount === 1) {
    cols[0] = marginL;
  } else {
    const span = innerW - 1;
    for (let i = 0; i < sampleCount; i += 1) {
      cols[i] = marginL + Math.round((i * span) / (sampleCount - 1));
    }
  }
  const rowStride = sampleCount * 3;
  const samples = new Uint8Array(height * rowStride);
  const rowVar = new Float32Array(height);
  const rowHash = new Uint32Array(height);
  const byteStride = width * 4;

  for (let y = 0; y < height; y += 1) {
    const rowOff = y * byteStride;
    const dstOff = y * rowStride;
    let diffSum = 0;
    let prevB = 0;
    let prevG = 0;
    let prevR = 0;
    let h = 2166136261; // FNV-1a 32-bit 量化行哈希，用于 O(H) 投票直击 1px 锐利峰值
    for (let i = 0; i < sampleCount; i += 1) {
      const p = rowOff + cols[i] * 4;
      const b = data[p];
      const g = data[p + 1];
      const r = data[p + 2];
      const d = dstOff + i * 3;
      samples[d] = b;
      samples[d + 1] = g;
      samples[d + 2] = r;
      if (i > 0) {
        diffSum += Math.abs(b - prevB) + Math.abs(g - prevG) + Math.abs(r - prevR);
      }
      // 4-bit 量化（容忍轻度抗锯齿 / 压缩抖动）
      h = Math.imul(h ^ (b >> 4), 16777619);
      h = Math.imul(h ^ (g >> 4), 16777619);
      h = Math.imul(h ^ (r >> 4), 16777619);
      prevB = b;
      prevG = g;
      prevR = r;
    }
    rowVar[y] = sampleCount > 1 ? diffSum / ((sampleCount - 1) * 3) : 0;
    rowHash[y] = h >>> 0;
  }

  return { width, height, sampleCount, rowStride, samples, rowVar, rowHash, marginL, marginR };
}

/** 计算两行采样签名的平均绝对通道差（0..255）。 */
function rowMad(sigA, yA, sigB, yB) {
  const n = sigA.rowStride;
  const a = sigA.samples;
  const b = sigB.samples;
  const offA = yA * n;
  const offB = yB * n;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const diff = a[offA + i] - b[offB + i];
    sum += diff < 0 ? -diff : diff;
  }
  return sum / n;
}

/** 计算整帧（避开滚动条区）在若干均匀采样行上的平均差，用于快速识别静止帧。 */
function frameMad(sigA, sigB, yStart = 0, yEnd = sigA.height, maxRows = 48) {
  const span = Math.max(0, yEnd - yStart);
  if (span <= 0) return 0;
  const n = Math.min(span, maxRows);
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const y = n === 1 ? yStart : yStart + Math.round((i * (span - 1)) / (n - 1));
    sum += rowMad(sigA, y, sigB, y);
  }
  return sum / n;
}

/**
 * 识别相邻两帧上下固定的顶栏 / 底栏高度（物理像素）：
 *   · 连续未变化行带视为候选固定区（各不超过帧高的 42%）；
 *   · 若边界处附带无纹理且无纵向边界过渡的纯色空白行，向内回缩，避免把页面空白边距误判成固定栏。
 */
function detectStaticBands(sigPrev, sigCurr) {
  const h = sigPrev.height;
  const maxTop = Math.floor(h * MAX_STATIC_RATIO);
  const maxBot = Math.floor(h * MAX_STATIC_RATIO);

  let top = 0;
  while (top < maxTop && rowMad(sigPrev, top, sigCurr, top) <= STATIC_ROW_MAD) {
    top += 1;
  }
  // 去掉顶栏末尾贴着滚动区的纯空白行（保留有水平纹理或与下一行有明显色差的分界行）
  while (top > 0) {
    const y = top - 1;
    const hasHoriz = sigPrev.rowVar[y] > 1.5;
    const hasVertEdge = y + 1 < h && rowMad(sigPrev, y, sigPrev, y + 1) > 2.0;
    if (hasHoriz || hasVertEdge) break;
    top -= 1;
  }

  let bot = 0;
  while (bot < maxBot && (top + bot) < h - MIN_SCROLL_BAND_H
    && rowMad(sigPrev, h - 1 - bot, sigCurr, h - 1 - bot) <= STATIC_ROW_MAD) {
    bot += 1;
  }
  while (bot > 0) {
    const y = h - bot;
    const hasHoriz = sigPrev.rowVar[y] > 1.5;
    const hasVertEdge = y - 1 >= 0 && rowMad(sigPrev, y, sigPrev, y - 1) > 2.0;
    if (hasHoriz || hasVertEdge) break;
    bot -= 1;
  }

  return { topBand: top, bottomBand: bot };
}

/** 竖直匹配失败时，快速检测是否存在显著横向平移（dx != 0, dy = 0）。 */
function detectHorizontalShift(prevFrame, currFrame, scrollTop, scrollBot, bestVerticalMad) {
  const { width, height, data: prevData } = prevFrame;
  const currData = currFrame.data;
  const bandH = scrollBot - scrollTop;
  if (width < 120 || bandH < MIN_SCROLL_BAND_H) return null;

  const maxDx = Math.min(160, Math.floor(width * 0.35));
  const candidates = [];
  for (const step of [16, 32, 48, 72, 100, 140]) {
    if (step <= maxDx) {
      candidates.push(step, -step);
    }
  }
  if (!candidates.length) return null;

  const rowSamples = Math.min(16, bandH);
  const byteStride = width * 4;
  const xStep = Math.max(1, Math.floor((width - maxDx) / 36));
  let best = null;

  for (const dx of candidates) {
    const xStart = dx > 0 ? dx : 0;
    const xEnd = dx > 0 ? width : width + dx;
    if (xEnd - xStart < 40) continue;

    let diffSum = 0;
    let count = 0;
    let varSum = 0;
    let varCount = 0;
    for (let r = 0; r < rowSamples; r += 1) {
      const y = rowSamples === 1 ? scrollTop : scrollTop + Math.round((r * (bandH - 1)) / (rowSamples - 1));
      const rowOff = y * byteStride;
      let lastLuma = -1;
      for (let x = xStart; x < xEnd; x += xStep) {
        const pPrev = rowOff + x * 4;
        const pCurr = rowOff + (x - dx) * 4;
        diffSum += Math.abs(prevData[pPrev] - currData[pCurr])
          + Math.abs(prevData[pPrev + 1] - currData[pCurr + 1])
          + Math.abs(prevData[pPrev + 2] - currData[pCurr + 2]);
        count += 3;
        const luma = (prevData[pPrev] + prevData[pPrev + 1] + prevData[pPrev + 2]) / 3;
        if (lastLuma >= 0) {
          varSum += Math.abs(luma - lastLuma);
          varCount += 1;
        }
        lastLuma = luma;
      }
    }
    if (count === 0) continue;
    const mad = diffSum / count;
    const avgVar = varCount > 0 ? varSum / varCount : 0;
    if (avgVar < 2.0) continue; // 忽略纯色区巧合
    if (!best || mad < best.mad) best = { dx, mad };
  }

  if (best && best.mad <= MAX_MATCH_MAD && best.mad * 1.8 < bestVerticalMad) {
    return best;
  }
  return null;
}

/**
 * 在可滚动区域 [topBand, height - bottomBand) 内计算最佳竖直位移 delta：
 *   · delta > 0：向下滚动（内容向上移，prev[scrollTop + delta + k] ≈ curr[scrollTop + k]）；
 *   · delta < 0：向上回滚；
 *   · delta = 0：静止未动。
 */
function findVerticalOffset(sigPrev, sigCurr, topBand, bottomBand, prevFrame = null, currFrame = null) {
  const scrollTop = topBand;
  const scrollBot = sigPrev.height - bottomBand;
  const scrollH = scrollBot - scrollTop;
  if (scrollH < MIN_SCROLL_BAND_H) {
    return { status: 'low-confidence', delta: 0, mad: 255, confidence: 0, matchRatio: 0 };
  }

  const zeroMad = frameMad(sigPrev, sigCurr, scrollTop, scrollBot, 48);
  if (zeroMad <= IDENTICAL_FRAME_MAD) {
    return { status: 'unchanged', delta: 0, mad: zeroMad, confidence: 1, matchRatio: 1 };
  }

  const minOverlap = Math.max(16, Math.min(scrollH - 1, Math.floor(scrollH * 0.15)));
  const maxDelta = scrollH - minOverlap;
  if (maxDelta < 1) {
    return { status: 'low-confidence', delta: 0, mad: zeroMad, confidence: 0, matchRatio: 0 };
  }

  const evalOffset = (d, maxSamples) => {
    const absD = Math.abs(d);
    const overlap = scrollH - absD;
    const startPrev = d >= 0 ? scrollTop + d : scrollTop;
    const startCurr = d >= 0 ? scrollTop : scrollTop - d;
    const n = Math.min(overlap, maxSamples);
    let madSum = 0;
    let matched = 0;
    let textured = 0;
    let vertVarSum = 0;
    let prevSampleY = -1;
    for (let i = 0; i < n; i += 1) {
      const k = n === 1 ? 0 : Math.round((i * (overlap - 1)) / (n - 1));
      const yP = startPrev + k;
      const yC = startCurr + k;
      const m = rowMad(sigPrev, yP, sigCurr, yC);
      madSum += m;
      if (m <= ROW_MATCH_TOL) matched += 1;
      if (sigPrev.rowVar[yP] > 2.0) textured += 1;
      if (prevSampleY >= 0) vertVarSum += rowMad(sigPrev, prevSampleY, sigPrev, yP);
      prevSampleY = yP;
    }
    const mad = madSum / n;
    const matchRatio = matched / n;
    const texturedRatio = textured / n;
    const vertVar = n > 1 ? vertVarSum / (n - 1) : 0;
    return { d, mad, matchRatio, texturedRatio, vertVar };
  };

  // 1a. 行哈希 O(H) 位移投票：对锐利文字/1px 线条直接命中精确整数位移，永不漏峰
  const hashIndex = new Map();
  for (let y = scrollTop; y < scrollBot; y += 1) {
    if (sigPrev.rowVar[y] <= 1.0) continue; // 跳过纯色行，避免无意义海量碰撞
    const h = sigPrev.rowHash[y];
    let list = hashIndex.get(h);
    if (!list) {
      list = [y];
      hashIndex.set(h, list);
    } else if (list.length < 16) {
      list.push(y);
    }
  }
  const voteMap = new Map();
  for (let yC = scrollTop; yC < scrollBot; yC += 1) {
    if (sigCurr.rowVar[yC] <= 1.0) continue;
    const list = hashIndex.get(sigCurr.rowHash[yC]);
    if (!list) continue;
    for (let i = 0; i < list.length; i += 1) {
      const d = list[i] - yC;
      if (d === 0 || d < -maxDelta || d > maxDelta) continue;
      voteMap.set(d, (voteMap.get(d) || 0) + 1);
    }
  }
  const votedCands = [...voteMap.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([d]) => d);

  // 1b. 粗搜索（小窗口全扫 step=1，大窗口 4px 步进）兜底平滑渐变/抗锯齿微漂移画面
  const coarseStep = scrollH > 400 ? 4 : scrollH > 260 ? 2 : 1;
  const posCands = [];
  const negCands = [];
  for (let d = 1; d <= maxDelta; d += coarseStep) {
    posCands.push(evalOffset(d, 16));
    negCands.push(evalOffset(-d, 16));
  }
  if (maxDelta % coarseStep !== 0) {
    posCands.push(evalOffset(maxDelta, 16));
    negCands.push(evalOffset(-maxDelta, 16));
  }
  posCands.sort((a, b) => a.mad - b.mad);
  negCands.sort((a, b) => a.mad - b.mad);

  const coarseTop = [...posCands.slice(0, 6), ...negCands.slice(0, 4)];

  // 2. 精搜索：汇总哈希投票候选与粗搜索候选邻域，逐像素 1px 精算
  const fineMap = new Map();
  const evalFine = (d) => {
    if (d === 0 || d < -maxDelta || d > maxDelta) return;
    if (!fineMap.has(d)) fineMap.set(d, evalOffset(d, 64));
  };
  for (const d of votedCands) {
    for (let dd = -2; dd <= 2; dd += 1) evalFine(d + dd);
  }
  for (const c of coarseTop) {
    for (let dd = -coarseStep; dd <= coarseStep; dd += 1) evalFine(c.d + dd);
  }
  // 顺手补几个较远基线位移，用于唯一性判别（区分真实内容重叠与纯色块巧合）
  const probeStep = Math.max(8, Math.floor(maxDelta / 6));
  for (let d = probeStep; d <= maxDelta; d += probeStep) {
    evalFine(d);
    evalFine(-d);
  }

  let best = null;
  for (const item of fineMap.values()) {
    if (!best
      || item.mad < best.mad - 1e-6
      || (Math.abs(item.mad - best.mad) <= 1e-6
        && (item.matchRatio > best.matchRatio || (item.matchRatio === best.matchRatio && Math.abs(item.d) < Math.abs(best.d))))) {
      best = item;
    }
  }
  if (!best) {
    return { status: 'low-confidence', delta: 0, mad: zeroMad, confidence: 0, matchRatio: 0 };
  }

  const distinctGap = Math.max(6, Math.floor(scrollH * 0.03));
  let secondBest = null;
  for (const item of fineMap.values()) {
    if (Math.abs(item.d - best.d) < distinctGap) continue;
    if (!secondBest || item.mad < secondBest.mad) secondBest = item;
  }

  const isBlank = best.texturedRatio < 0.05 && best.vertVar < 2.0;
  const sepMargin = secondBest ? Math.max(0, secondBest.mad - best.mad) : 255;
  const uniqueEnough = !secondBest || sepMargin >= 2.0 || (best.mad <= 1.0 && sepMargin >= 0.8);
  const valid = !isBlank && best.mad <= MAX_MATCH_MAD && best.matchRatio >= MIN_MATCH_RATIO && uniqueEnough;

  if (valid) {
    const madScore = Math.max(0, 1 - best.mad / (MAX_MATCH_MAD * 1.5));
    const confidence = Number(Math.min(1, madScore * 0.6 + best.matchRatio * 0.4).toFixed(3));
    return {
      status: best.d < 0 ? 'reversed' : 'matched',
      delta: best.d,
      mad: Number(best.mad.toFixed(3)),
      confidence,
      matchRatio: Number(best.matchRatio.toFixed(3)),
    };
  }

  if (prevFrame && currFrame) {
    const horiz = detectHorizontalShift(prevFrame, currFrame, scrollTop, scrollBot, best.mad);
    if (horiz) {
      return {
        status: 'horizontal',
        delta: 0,
        dx: horiz.dx,
        mad: Number(horiz.mad.toFixed(3)),
        confidence: 0,
        matchRatio: 0,
      };
    }
  }

  return {
    status: 'low-confidence',
    delta: 0,
    mad: Number(best.mad.toFixed(3)),
    confidence: 0,
    matchRatio: Number(best.matchRatio.toFixed(3)),
  };
}

/** 从 BGRA 帧裁出 [yStart, yEnd) 行区间的新拷贝。 */
function sliceRows(frame, yStart, yEnd) {
  const stride = frame.width * 4;
  const from = Math.max(0, yStart) * stride;
  const to = Math.min(frame.height, yEnd) * stride;
  if (to <= from) return Buffer.alloc(0);
  return Buffer.from(frame.data.subarray(from, to));
}

function cloneFrame(frame) {
  const bytes = frame.width * frame.height * 4;
  return {
    width: frame.width,
    height: frame.height,
    data: Buffer.from(frame.data.subarray(0, bytes)),
  };
}

/**
 * 创建有状态的滚动长图拼接器：
 *   · addFrame(frame) 逐帧追加，返回 { status, delta, totalHeight, frames, topBand, bottomBand, reachedLimit, ... }；
 *   · finalize() 输出完整 BGRA 长图 { width, height, data, frames, topBand, bottomBand, reachedLimit }；
 *   · dispose() 释放中间帧内存。
 */
function createScrollStitcher({
  maxHeight = DEFAULT_MAX_HEIGHT,
  maxPixels = DEFAULT_MAX_PIXELS,
  maxConsecutiveMismatch = DEFAULT_MAX_CONSECUTIVE_MISMATCH,
} = {}) {
  let width = 0;
  let height = 0;
  let maxH = maxHeight;
  let prevFrame = null;
  let prevSig = null;
  let hasScrolled = false;
  let topBand = 0;
  let bottomBand = 0;
  let bodyHeight = 0;
  let chunks = [];
  let footerBuf = Buffer.alloc(0);
  let acceptedFrames = 0;
  let consecutiveMismatch = 0;
  let reachedLimit = false;

  const totalHeight = () => bodyHeight + (hasScrolled ? bottomBand : 0);

  function addFrame(frame) {
    if (!frame || !frame.data || !(frame.width > 0) || !(frame.height > 0)) {
      return { status: 'invalid', delta: 0, totalHeight: totalHeight(), frames: acceptedFrames };
    }
    const needBytes = frame.width * frame.height * 4;
    if (frame.data.length < needBytes) {
      return { status: 'invalid', delta: 0, totalHeight: totalHeight(), frames: acceptedFrames };
    }

    if (!prevFrame) {
      width = frame.width;
      height = frame.height;
      maxH = effectiveMaxHeight(width, maxHeight, maxPixels);
      prevFrame = cloneFrame(frame);
      prevSig = extractSignature(prevFrame);
      const keepRows = Math.min(height, maxH);
      chunks = [sliceRows(prevFrame, 0, keepRows)];
      bodyHeight = keepRows;
      acceptedFrames = 1;
      reachedLimit = keepRows >= maxH;
      return {
        status: reachedLimit ? 'limit-reached' : 'init',
        delta: 0,
        totalHeight: bodyHeight,
        frames: acceptedFrames,
        topBand: 0,
        bottomBand: 0,
        reachedLimit,
      };
    }

    if (frame.width !== width || frame.height !== height) {
      return {
        status: 'size-mismatch',
        delta: 0,
        totalHeight: totalHeight(),
        frames: acceptedFrames,
        topBand,
        bottomBand,
        reachedLimit,
      };
    }

    if (reachedLimit) {
      return {
        status: 'limit-reached',
        delta: 0,
        totalHeight: totalHeight(),
        frames: acceptedFrames,
        topBand,
        bottomBand,
        reachedLimit: true,
      };
    }

    const currSig = extractSignature(frame);
    if (frameMad(prevSig, currSig, 0, height, 48) <= IDENTICAL_FRAME_MAD) {
      return {
        status: 'unchanged',
        delta: 0,
        totalHeight: totalHeight(),
        frames: acceptedFrames,
        topBand,
        bottomBand,
        reachedLimit,
      };
    }

    const bands = detectStaticBands(prevSig, currSig);
    const effTop = hasScrolled ? Math.min(topBand, bands.topBand) : bands.topBand;
    const effBot = hasScrolled ? Math.min(bottomBand, bands.bottomBand) : bands.bottomBand;

    const match = findVerticalOffset(prevSig, currSig, effTop, effBot, prevFrame, frame);
    if (match.status === 'unchanged') {
      return {
        status: 'unchanged',
        delta: 0,
        totalHeight: totalHeight(),
        frames: acceptedFrames,
        topBand,
        bottomBand,
        reachedLimit,
      };
    }
    if (match.status === 'reversed') {
      consecutiveMismatch = 0;
      return {
        status: 'reversed',
        delta: match.delta,
        totalHeight: totalHeight(),
        frames: acceptedFrames,
        topBand,
        bottomBand,
        confidence: match.confidence,
        mad: match.mad,
        reachedLimit,
      };
    }
    if (match.status === 'horizontal') {
      return {
        status: 'horizontal',
        delta: 0,
        dx: match.dx,
        totalHeight: totalHeight(),
        frames: acceptedFrames,
        topBand,
        bottomBand,
        reachedLimit,
      };
    }
    if (match.status !== 'matched') {
      consecutiveMismatch += 1;
      const status = consecutiveMismatch >= maxConsecutiveMismatch ? 'scene-changed' : 'low-confidence';
      return {
        status,
        delta: 0,
        mad: match.mad,
        confidence: match.confidence,
        consecutiveMismatch,
        totalHeight: totalHeight(),
        frames: acceptedFrames,
        topBand,
        bottomBand,
        reachedLimit,
      };
    }

    // 匹配成功：向下位移 delta > 0
    consecutiveMismatch = 0;
    const delta = match.delta;

    if (!hasScrolled) {
      hasScrolled = true;
      topBand = effTop;
      bottomBand = effBot;
      if (bottomBand > 0) {
        // 将首帧末尾的固定底栏暂存到 footerBuf，只在 finalize() 时贴到整张长图最底部
        const firstBodyRows = Math.max(0, height - bottomBand);
        chunks = [sliceRows(prevFrame, 0, firstBodyRows)];
        bodyHeight = firstBodyRows;
        footerBuf = sliceRows(frame, height - bottomBand, height);
      }
    } else {
      if (effTop < topBand) topBand = effTop;
      if (effBot < bottomBand) {
        // 之前被误算进底栏的几行实际是可滚动内容：从上一帧补回，确保无缝零丢行
        const extraStart = height - bottomBand;
        const extraEnd = height - effBot;
        const roomBefore = Math.max(0, maxH - (bodyHeight + effBot));
        const extraRows = Math.min(extraEnd - extraStart, roomBefore);
        if (extraRows > 0) {
          chunks.push(sliceRows(prevFrame, extraStart, extraStart + extraRows));
          bodyHeight += extraRows;
        }
        bottomBand = effBot;
      }
    }

    const room = Math.max(0, maxH - (bodyHeight + bottomBand));
    const take = Math.min(delta, room);
    if (take > 0) {
      const stripStart = height - bottomBand - delta;
      chunks.push(sliceRows(frame, stripStart, stripStart + take));
      bodyHeight += take;
    }

    footerBuf = bottomBand > 0 ? sliceRows(frame, height - bottomBand, height) : Buffer.alloc(0);
    prevFrame = cloneFrame(frame);
    prevSig = currSig;
    acceptedFrames += 1;
    reachedLimit = (bodyHeight + bottomBand) >= maxH;

    return {
      status: reachedLimit ? 'limit-reached' : 'appended',
      delta: take,
      rawDelta: delta,
      totalHeight: totalHeight(),
      frames: acceptedFrames,
      topBand,
      bottomBand,
      confidence: match.confidence,
      mad: match.mad,
      reachedLimit,
    };
  }

  function finalize() {
    if (!prevFrame || width <= 0) {
      return { width: 0, height: 0, data: Buffer.alloc(0), frames: 0, topBand: 0, bottomBand: 0, reachedLimit: false };
    }
    const finalHeight = totalHeight();
    const stride = width * 4;
    const out = Buffer.allocUnsafe(finalHeight * stride);
    let offset = 0;
    for (const chunk of chunks) {
      if (!chunk.length) continue;
      chunk.copy(out, offset);
      offset += chunk.length;
    }
    if (hasScrolled && bottomBand > 0 && footerBuf.length) {
      footerBuf.copy(out, offset);
      offset += footerBuf.length;
    }
    return {
      width,
      height: finalHeight,
      data: out,
      frames: acceptedFrames,
      topBand,
      bottomBand,
      reachedLimit,
    };
  }

  /** 只读检查给定帧是否与上一已接受帧一致（用于过冲回滚确认，不追加、不改变内部状态）。 */
  function matchesLastFrame(frame) {
    if (!prevFrame || !prevSig || !frame || !frame.data) return false;
    if (frame.width !== width || frame.height !== height) return false;
    if (frame.data.length < width * height * 4) return false;
    const sig = extractSignature(frame);
    if (frameMad(prevSig, sig, 0, height, 48) <= IDENTICAL_FRAME_MAD) return true;
    if (hasScrolled && (topBand > 0 || bottomBand > 0)) {
      return frameMad(prevSig, sig, topBand, height - bottomBand, 48) <= IDENTICAL_FRAME_MAD;
    }
    return false;
  }

  function dispose() {
    prevFrame = null;
    prevSig = null;
    chunks = [];
    footerBuf = Buffer.alloc(0);
  }

  return {
    addFrame,
    matchesLastFrame,
    finalize,
    dispose,
    getState: () => ({
      width,
      height: totalHeight(),
      frames: acceptedFrames,
      topBand,
      bottomBand,
      reachedLimit,
      maxHeight: maxH,
    }),
  };
}

module.exports = {
  DEFAULT_MAX_HEIGHT,
  DEFAULT_MAX_PIXELS,
  MIN_SCROLL_BAND_H,
  IDENTICAL_FRAME_MAD,
  effectiveMaxHeight,
  extractSignature,
  rowMad,
  frameMad,
  detectStaticBands,
  detectHorizontalShift,
  findVerticalOffset,
  createScrollStitcher,
};
