'use strict';

// 主进程长任务感知的 SSE 事件流驱动器（POST /api/stream）：
//   · 连上服务端账号级事件总线后，收到 hello / run.start / run.end / question / notice 等状态变化信号时
//     经 60ms 防抖立即唤醒主进程对账，把任务栏角标与完成/提问通知延迟从秒级轮询压到几十毫秒，同时消除两拍之间的快轮漏报；
//   · 忽略 session.touch / suggestion / archive 等纯列表增量事件，聊天吐字期间零多余请求；
//   · 自带半开连接看门狗（服务端每 10s 发 ': ping'，默认 28s 无任何字节即掐断重连）与最近收包时间戳（供健康巡检省去重复 /healthz）；
//   · 服务端返回 204 / 404（旧版或快照桶）或 401 / 403（当前主进程无直接凭据，如远端网页 cookie 登录）时进入静默挂起，
//     由调用方在换服务器、服务重启恢复或凭据更新时 reset()，绝不死循环刷连接。

const http = require('node:http');
const https = require('node:https');

const TRIGGER_TYPES = new Set([
  'hello',
  'run.start',
  'run.end',
  'question',
  'notice',
  'peer',
  'peer.hold',
  'peer.clear',
  'ext',
  'collab.runs',
]);

const TERMINAL_HTTP_STATUS = new Set([204, 401, 403, 404, 405, 410]);

function defaultOpenStream({ url, headers, onStatus, onChunk, onEnd, onError }) {
  let u;
  try { u = new URL(url); } catch (err) {
    queueMicrotask(() => onError(err));
    return { abort() {} };
  }
  const mod = u.protocol === 'https:' ? https : http;
  const req = mod.request(u, {
    method: 'POST',
    headers: {
      Accept: 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Content-Length': '0',
      ...headers,
    },
  }, (res) => {
    const code = Number(res.statusCode) || 0;
    onStatus(code);
    if (code !== 200) {
      res.resume();
      return;
    }
    res.setEncoding('utf8');
    res.on('data', (chunk) => onChunk(chunk));
    res.on('end', () => onEnd());
    res.on('error', (err) => onError(err));
  });
  req.on('error', (err) => onError(err));
  req.end();
  return {
    abort() {
      try { req.destroy(); } catch {}
    },
  };
}

function createAgentStream({
  getTarget,          // () => { origin: string, token?: string } | null
  onSignal,           // (info: { type: string, event?: object }) => void
  onDisconnect,       // () => void（原本已连上但突然断开时回调，可顺手触发一次健康检查）
  openStream = defaultOpenStream,
  debounceMs = 60,
  watchdogMs = 28_000,
  minBackoffMs = 1000,
  maxBackoffMs = 30_000,
  log = () => {},
} = {}) {
  let running = false;
  let connected = false;
  let suspendedForKey = '';   // `${origin}|${token}` 返回 204/401/404 时暂停重连，直到 target 变化或显式 reset()
  let currentHandle = null;
  let reconnectTimer = null;
  let watchdogTimer = null;
  let debounceTimer = null;
  let pendingSignal = null;
  let backoffAttempt = 0;
  let lastByteTime = 0;
  let connSeq = 0;

  function clearTimers() {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (watchdogTimer) { clearTimeout(watchdogTimer); watchdogTimer = null; }
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    pendingSignal = null;
  }

  function armWatchdog(seq) {
    if (watchdogTimer) clearTimeout(watchdogTimer);
    if (!running || !(watchdogMs > 0)) return;
    watchdogTimer = setTimeout(() => {
      watchdogTimer = null;
      if (!running || seq !== connSeq) return;
      log('[agent-stream] 心跳超时，重连事件流');
      dropCurrent(true);
      scheduleReconnect();
    }, watchdogMs);
    watchdogTimer.unref?.();
  }

  function emitDebounced(info) {
    pendingSignal = info;
    if (debounceTimer) return;
    if (!(debounceMs > 0)) {
      const s = pendingSignal;
      pendingSignal = null;
      try { onSignal?.(s); } catch {}
      return;
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      const s = pendingSignal;
      pendingSignal = null;
      if (running && s) {
        try { onSignal?.(s); } catch {}
      }
    }, debounceMs);
    debounceTimer.unref?.();
  }

  function dropCurrent(notifyDisconnect = false) {
    const wasConnected = connected;
    connected = false;
    connSeq += 1;
    if (watchdogTimer) { clearTimeout(watchdogTimer); watchdogTimer = null; }
    if (currentHandle) {
      const h = currentHandle;
      currentHandle = null;
      try { h.abort(); } catch {}
    }
    if (wasConnected && notifyDisconnect) {
      try { onDisconnect?.(); } catch {}
    }
  }

  function scheduleReconnect() {
    if (!running || reconnectTimer) return;
    const delay = Math.min(maxBackoffMs, minBackoffMs * (2 ** Math.min(6, backoffAttempt++)));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
    reconnectTimer.unref?.();
  }

  function parseSseBlock(block) {
    if (!block) return;
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue; // ': ping' 心跳注释只刷新字节时间，不进 JSON 解析
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (!dataLines.length) return;
    let payload;
    try { payload = JSON.parse(dataLines.join('\n')); } catch { return; }
    const type = String(payload?.type || '');
    if (TRIGGER_TYPES.has(type)) {
      emitDebounced({ type, event: payload });
    }
  }

  function connect() {
    if (!running || currentHandle) return;
    const target = typeof getTarget === 'function' ? getTarget() : null;
    const origin = String(target?.origin || '').replace(/\/+$/, '');
    if (!origin) {
      scheduleReconnect();
      return;
    }
    const token = String(target?.token || '');
    const targetKey = `${origin}|${token}`;
    if (suspendedForKey && suspendedForKey === targetKey) return;

    const seq = ++connSeq;
    let buffer = '';
    const headers = token ? { Authorization: 'Bearer ' + token } : {};

    currentHandle = openStream({
      url: `${origin}/api/stream`,
      headers,
      onStatus(code) {
        if (seq !== connSeq || !running) return;
        if (code === 200) {
          connected = true;
          backoffAttempt = 0;
          lastByteTime = Date.now();
          armWatchdog(seq);
          return;
        }
        dropCurrent(false);
        if (TERMINAL_HTTP_STATUS.has(code)) {
          // 旧版服务端 / 远端无直接 Bearer 令牌：静默挂起，主进程自动按原轮询间隔工作
          suspendedForKey = targetKey;
          return;
        }
        scheduleReconnect();
      },
      onChunk(chunk) {
        if (seq !== connSeq || !running) return;
        lastByteTime = Date.now();
        armWatchdog(seq);
        buffer += String(chunk || '');
        // 防异常超大非换行块撑爆内存
        if (buffer.length > 2 * 1024 * 1024) {
          buffer = '';
          return;
        }
        let sepIdx;
        while ((sepIdx = buffer.search(/\r?\n\r?\n/)) !== -1) {
          const block = buffer.slice(0, sepIdx);
          const match = /\r?\n\r?\n/.exec(buffer.slice(sepIdx));
          buffer = buffer.slice(sepIdx + (match ? match[0].length : 2));
          parseSseBlock(block);
        }
      },
      onEnd() {
        if (seq !== connSeq || !running) return;
        dropCurrent(true);
        scheduleReconnect();
      },
      onError() {
        if (seq !== connSeq || !running) return;
        dropCurrent(true);
        scheduleReconnect();
      },
    });
  }

  function start() {
    if (running) return;
    running = true;
    backoffAttempt = 0;
    connect();
  }

  function stop() {
    running = false;
    suspendedForKey = '';
    clearTimers();
    dropCurrent(false);
  }

  function reset() {
    suspendedForKey = '';
    backoffAttempt = 0;
    if (!running) return;
    clearTimers();
    dropCurrent(false);
    connect();
  }

  return {
    start,
    stop,
    reset,
    isConnected: () => connected,
    lastByteAt: () => lastByteTime,
  };
}

module.exports = {
  TRIGGER_TYPES,
  createAgentStream,
};
