'use strict';

// macOS 滚动长截图的滚轮注入器（纯系统内置 /usr/bin/osascript -l JavaScript + CoreGraphics ObjC 桥）：
//   · 零外部依赖、不需要 Xcode / Swift 编译器，打包后运行时即开即用；
//   · 维护单个常驻 osascript 子进程，经 stdin/stdout JSON 行协议收发命令，避免每步冷启动 ObjC 桥（~100ms → <2ms）；
//   · 使用定参 API CGEventCreateScrollWheelEvent2（避开 arm64 上变参 CGEventCreateScrollWheelEvent 的 ABI 隐患），
//     每个事件均显式设置 kCGScrollWheelEventIsContinuous(88)=1、kCGScrollWheelEventDeltaAxis1(11)=0、
//     kCGScrollWheelEventPointDeltaAxis1(96)=dy 与 kCGScrollWheelEventFixedPtDeltaAxis1(93)=dy*65536（16.16 定点），
//     避免被 App 当成离散鼠标滚轮按行加速；经 CGEventSetLocation 设定选区中心坐标并通过 CGEventPost(kCGHIDEventTap) 投递；
//   · 开始自动滚动时先将指针轻移一次到选区中心（不点击，不抢前台焦点），确保 macOS WindowServer 按悬停位置准确路由滚轮；
//   · 非 macOS 一律空操作；dispose() 必退出子进程并用 SIGTERM 兜底。

const { spawn: nodeSpawn } = require('node:child_process');
const shell = require('./mac-shell.cjs');

const OSASCRIPT_BIN = '/usr/bin/osascript';
const DEFAULT_SCROLL_RATIO = 0.35;
const DEFAULT_MAX_STEP_PX = 40;
const DEFAULT_STEP_INTERVAL_MS = 12;
const DEFAULT_CMD_TIMEOUT_MS = 3000;

/** 根据选区 DIP 高度计算单步自动滚动像素量（向下为负，约 35%，留足重叠给拼接闭环控制）。 */
function computeAutoScrollDelta(selectionHeightDip, ratio = DEFAULT_SCROLL_RATIO) {
  const h = Math.max(80, Number(selectionHeightDip) || 0);
  const clampedRatio = Math.max(0.15, Math.min(0.75, Number(ratio) || DEFAULT_SCROLL_RATIO));
  return -Math.max(24, Math.round(h * clampedRatio));
}

/** 将较大的单步滚轮像素量拆成多段平滑微步（总和精确相等），避免部分 App 对单次超大 delta 截断或过猛惯性。 */
function splitScrollDelta(totalDy, maxStepPx = DEFAULT_MAX_STEP_PX) {
  const dy = Math.round(Number(totalDy) || 0);
  if (dy === 0) return [];
  const cap = Math.max(10, Math.round(Number(maxStepPx) || DEFAULT_MAX_STEP_PX));
  const abs = Math.abs(dy);
  const sign = dy < 0 ? -1 : 1;
  const count = Math.max(1, Math.ceil(abs / cap));
  const base = Math.floor(abs / count);
  const rem = abs - base * count;
  const out = [];
  for (let i = 0; i < count; i += 1) {
    out.push(sign * (base + (i < rem ? 1 : 0)));
  }
  return out;
}

/**
 * 常驻 JXA（osascript -l JavaScript）脚本：
 *   stdin 每行一条 JSON 命令：
 *     {"id":1,"op":"move","x":500,"y":400}
 *     {"id":2,"op":"scroll","x":500,"y":400,"deltas":[-70,-70,-70],"intervalMs":12}
 *     {"id":3,"op":"quit"}
 *   stdout 通过无缓冲 NSFileHandle.fileHandleWithStandardOutput 即时回传 {"id":...,"ok":true|false,"error":...}\n。
 */
const JXA_WHEEL_WORKER_SCRIPT = [
  "ObjC.import('Foundation');",
  "ObjC.import('CoreGraphics');",
  "if (typeof $.CGEventCreateScrollWheelEvent2 !== 'function') {",
  "  ObjC.bindFunction('CGEventCreateScrollWheelEvent2', ['void *', ['void *', 'unsigned int', 'unsigned int', 'int', 'int', 'int']]);",
  "}",
  "if (typeof $.CGEventSetIntegerValueField !== 'function') {",
  "  ObjC.bindFunction('CGEventSetIntegerValueField', ['void', ['void *', 'unsigned int', 'long long']]);",
  "}",
  "if (typeof $.CGEventSetLocation !== 'function') {",
  "  ObjC.bindFunction('CGEventSetLocation', ['void', ['void *', 'CGPoint']]);",
  "}",
  "if (typeof $.CGEventPost !== 'function') {",
  "  ObjC.bindFunction('CGEventPost', ['void', ['unsigned int', 'void *']]);",
  "}",
  "var kCGHIDEventTap = 0;",
  "var kCGEventMouseMoved = 5;",
  "var kCGEventScrollWheel = 22;",
  "var kCGScrollEventUnitPixel = 1;",
  "var kCGScrollWheelEventDeltaAxis1 = 11;",
  "var kCGScrollWheelEventIsContinuous = 88;",
  "var kCGScrollWheelEventFixedPtDeltaAxis1 = 93;",
  "var kCGScrollWheelEventPointDeltaAxis1 = 96;",
  "var nil = $();",
  "var stdoutHandle = $.NSFileHandle.fileHandleWithStandardOutput;",
  "function writeLine(obj) {",
  "  var data = $(JSON.stringify(obj) + '\\n').dataUsingEncoding($.NSUTF8StringEncoding);",
  "  stdoutHandle.writeData(data);",
  "}",
  "function isNullRef(ref) {",
  "  if (!ref) return true;",
  "  try { if (typeof ref.isNil === 'function' && ref.isNil()) return true; } catch (e) {}",
  "  return false;",
  "}",
  "function makePt(x, y) {",
  "  return typeof $.CGPointMake === 'function' ? $.CGPointMake(x, y) : { x: x, y: y };",
  "}",
  "function postMove(x, y) {",
  "  var pt = makePt(x, y);",
  "  var ev = $.CGEventCreateMouseEvent(nil, kCGEventMouseMoved, pt, 0);",
  "  if (isNullRef(ev)) throw new Error('CGEventCreateMouseEvent failed');",
  "  $.CGEventPost(kCGHIDEventTap, ev);",
  "}",
  "function postPixelScroll(x, y, dy) {",
  "  var pt = makePt(x, y);",
  "  var ev = $.CGEventCreateScrollWheelEvent2(nil, kCGScrollEventUnitPixel, 1, 0, 0, 0);",
  "  if (isNullRef(ev)) {",
  "    ev = $.CGEventCreate(nil);",
  "    if (isNullRef(ev)) throw new Error('CGEventCreateScrollWheelEvent2 failed');",
  "    $.CGEventSetType(ev, kCGEventScrollWheel);",
  "  }",
  "  $.CGEventSetIntegerValueField(ev, kCGScrollWheelEventIsContinuous, 1);",
  "  $.CGEventSetIntegerValueField(ev, kCGScrollWheelEventDeltaAxis1, 0);",
  "  $.CGEventSetIntegerValueField(ev, kCGScrollWheelEventPointDeltaAxis1, dy);",
  "  $.CGEventSetIntegerValueField(ev, kCGScrollWheelEventFixedPtDeltaAxis1, dy * 65536);",
  "  $.CGEventSetLocation(ev, pt);",
  "  $.CGEventPost(kCGHIDEventTap, ev);",
  "}",
  "var stdinHandle = $.NSFileHandle.fileHandleWithStandardInput;",
  "var pending = '';",
  "function handleLine(line) {",
  "  var cmd;",
  "  try { cmd = JSON.parse(line); } catch (e) { writeLine({ id: 0, ok: false, error: 'bad json' }); return true; }",
  "  if (cmd.op === 'quit') { writeLine({ id: cmd.id || 0, ok: true }); return false; }",
  "  try {",
  "    var x = Number(cmd.x) || 0;",
  "    var y = Number(cmd.y) || 0;",
  "    if (cmd.op === 'move') {",
  "      postMove(x, y);",
  "    } else if (cmd.op === 'scroll') {",
  "      var deltas = Array.isArray(cmd.deltas) ? cmd.deltas : [Number(cmd.dy) || 0];",
  "      var gap = Math.max(0, Number(cmd.intervalMs) || 0) / 1000;",
  "      for (var i = 0; i < deltas.length; i += 1) {",
  "        var d = Math.round(Number(deltas[i]) || 0);",
  "        if (d !== 0) postPixelScroll(x, y, d);",
  "        if (gap > 0 && i + 1 < deltas.length) $.NSThread.sleepForTimeInterval(gap);",
  "      }",
  "    } else {",
  "      throw new Error('unknown op: ' + String(cmd.op));",
  "    }",
  "    writeLine({ id: cmd.id || 0, ok: true });",
  "  } catch (err) {",
  "    writeLine({ id: cmd.id || 0, ok: false, error: String(err && err.message ? err.message : err) });",
  "  }",
  "  return true;",
  "}",
  "writeLine({ ready: true });",
  "var running = true;",
  "while (running) {",
  "  var chunk = stdinHandle.availableData;",
  "  if (!chunk || !(Number(chunk.length) > 0)) break;",
  "  pending += ObjC.unwrap($.NSString.alloc.initWithDataEncoding(chunk, $.NSUTF8StringEncoding)) || '';",
  "  var idx;",
  "  while (running && (idx = pending.indexOf('\\n')) >= 0) {",
  "    var line = pending.slice(0, idx).trim();",
  "    pending = pending.slice(idx + 1);",
  "    if (line) running = handleLine(line);",
  "  }",
  "}",
].join('\n');

const noopScrollInjector = () => ({
  moveCursor: async () => ({ ok: false, reason: 'unsupported' }),
  scrollAt: async () => ({ ok: false, reason: 'unsupported' }),
  dispose: () => {},
  isRunning: () => false,
});

function createScrollInjector({
  spawn = nodeSpawn,
  platform = process.platform,
  cmdTimeoutMs = DEFAULT_CMD_TIMEOUT_MS,
  stepIntervalMs = DEFAULT_STEP_INTERVAL_MS,
  maxStepPx = DEFAULT_MAX_STEP_PX,
  log = () => {},
} = {}) {
  if (!shell.isMac(platform)) return noopScrollInjector();

  let child = null;
  let seq = 0;
  let stdoutBuf = '';
  let stderrText = '';
  let disposed = false;
  const pending = new Map();

  function rejectAll(reason) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, reason });
    }
    pending.clear();
  }

  function handleLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (msg.ready) return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    entry.resolve(msg.ok ? { ok: true } : { ok: false, reason: String(msg.error || 'inject-failed') });
  }

  function ensureStarted() {
    if (disposed) return false;
    if (child && !child.killed && child.exitCode === null) return true;
    stdoutBuf = '';
    stderrText = '';
    try {
      child = spawn(OSASCRIPT_BIN, ['-l', 'JavaScript', '-e', JXA_WHEEL_WORKER_SCRIPT], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      log('[mac-scroll-inject] 启动 osascript 失败：' + (error?.message || error));
      child = null;
      return false;
    }
    child.stdout?.on?.('data', (chunk) => {
      stdoutBuf += String(chunk || '');
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        handleLine(line);
      }
    });
    child.stderr?.on?.('data', (chunk) => {
      if (stderrText.length < 1024) stderrText += String(chunk || '');
    });
    child.on?.('error', (error) => {
      const reason = String(error?.message || error);
      log('[mac-scroll-inject] osascript 进程异常：' + reason);
      child = null;
      rejectAll(reason);
    });
    child.on?.('close', (code, signal) => {
      const reason = stderrText.trim() || (signal ? `signal ${signal}` : `exit ${code ?? 0}`);
      child = null;
      if (pending.size > 0) rejectAll(reason);
    });
    return true;
  }

  function sendCommand(payload) {
    if (disposed) return Promise.resolve({ ok: false, reason: 'disposed' });
    if (!ensureStarted() || !child || !child.stdin) {
      return Promise.resolve({ ok: false, reason: 'spawn-failed' });
    }
    const id = ++seq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, reason: 'timeout' });
      }, Math.max(50, Number(cmdTimeoutMs) || DEFAULT_CMD_TIMEOUT_MS));
      timer.unref?.();
      pending.set(id, { resolve, timer });
      try {
        child.stdin.write(JSON.stringify({ ...payload, id }) + '\n');
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        resolve({ ok: false, reason: String(error?.message || error) });
      }
    });
  }

  async function moveCursor({ x, y }) {
    return sendCommand({ op: 'move', x: Math.round(Number(x) || 0), y: Math.round(Number(y) || 0) });
  }

  async function scrollAt({ x, y, dy }) {
    const deltas = splitScrollDelta(dy, maxStepPx);
    if (!deltas.length) return { ok: true, skipped: true };
    return sendCommand({
      op: 'scroll',
      x: Math.round(Number(x) || 0),
      y: Math.round(Number(y) || 0),
      deltas,
      intervalMs: stepIntervalMs,
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    rejectAll('disposed');
    const proc = child;
    child = null;
    if (!proc) return;
    try { proc.stdin?.write?.(JSON.stringify({ id: ++seq, op: 'quit' }) + '\n'); } catch {}
    try { proc.stdin?.end?.(); } catch {}
    const killTimer = setTimeout(() => {
      try { if (proc.exitCode === null && !proc.killed) proc.kill('SIGTERM'); } catch {}
    }, 300);
    killTimer.unref?.();
  }

  return {
    moveCursor,
    scrollAt,
    dispose,
    isRunning: () => Boolean(child && !child.killed && child.exitCode === null),
  };
}

module.exports = {
  OSASCRIPT_BIN,
  DEFAULT_SCROLL_RATIO,
  DEFAULT_MAX_STEP_PX,
  DEFAULT_STEP_INTERVAL_MS,
  JXA_WHEEL_WORKER_SCRIPT,
  computeAutoScrollDelta,
  splitScrollDelta,
  createScrollInjector,
};
