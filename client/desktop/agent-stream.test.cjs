'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAgentStream } = require('./agent-stream.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('SSE 事件流：只对任务状态事件触发防抖信号，忽略 session.touch 吐字噪声，心跳刷新存活时间', async () => {
  const signals = [];
  let hooks = null;
  let aborted = 0;

  const stream = createAgentStream({
    getTarget: () => ({ origin: 'http://127.0.0.1:8787', token: 'sec-1' }),
    onSignal: (s) => signals.push(s.type),
    debounceMs: 25,
    watchdogMs: 500,
    openStream: (opts) => {
      assert.equal(opts.url, 'http://127.0.0.1:8787/api/stream');
      assert.equal(opts.headers.Authorization, 'Bearer sec-1');
      hooks = opts;
      return { abort() { aborted++; } };
    },
  });

  try {
    stream.start();
    assert.ok(hooks);
    hooks.onStatus(200);
    assert.equal(stream.isConnected(), true);
    const t0 = stream.lastByteAt();
    assert.ok(t0 > 0);

    // 连续推 hello + 高频 session.touch + run.start：防抖合并为 1 次信号
    hooks.onChunk('data: {"type":"hello","runs":[]}\n\n');
    hooks.onChunk('data: {"type":"session.touch","sessionId":"s1"}\n\n');
    hooks.onChunk('data: {"type":"run.start","sessionId":"s1"}\n\n');
    await sleep(45);
    assert.deepEqual(signals, ['run.start']);

    // 纯噪声（session.touch / suggestion / ping 心跳）绝不触发信号，但刷新 lastByteAt
    await sleep(10);
    hooks.onChunk(': ping\n\ndata: {"type":"session.touch","sessionId":"s1"}\n\ndata: {"type":"suggestion","text":"ok"}\n\n');
    await sleep(45);
    assert.deepEqual(signals, ['run.start']);
    assert.ok(stream.lastByteAt() >= t0);

    // 半包拼接测试：分两段到达的 notice 帧正常触发
    hooks.onChunk('data: {"type":"not');
    hooks.onChunk('ice","id":"n1"}\r\n\r\n');
    await sleep(45);
    assert.deepEqual(signals, ['run.start', 'notice']);
  } finally {
    stream.stop();
  }
  assert.equal(stream.isConnected(), false);
  assert.ok(aborted >= 1);
});

test('SSE 事件流：收到 401/404 时静默挂起不刷屏重连，reset() 后重新恢复连接', async () => {
  let attempts = 0;
  let statusToReturn = 401;
  const stream = createAgentStream({
    getTarget: () => ({ origin: 'https://remote.example.com', token: '' }),
    debounceMs: 0,
    minBackoffMs: 20,
    openStream: (opts) => {
      attempts++;
      queueMicrotask(() => opts.onStatus(statusToReturn));
      return { abort() {} };
    },
  });

  try {
    stream.start();
    await sleep(60);
    assert.equal(attempts, 1, '401 后应静默挂起，不持续重试');
    assert.equal(stream.isConnected(), false);

    statusToReturn = 200;
    stream.reset();
    await sleep(20);
    assert.equal(attempts, 2);
    assert.equal(stream.isConnected(), true);
  } finally {
    stream.stop();
  }
});

test('SSE 事件流：心跳看门狗超时自动掐断半开死连接并重连', async () => {
  let attempts = 0;
  let disconnects = 0;
  const stream = createAgentStream({
    getTarget: () => ({ origin: 'http://127.0.0.1:8787', token: 't' }),
    onDisconnect: () => { disconnects++; },
    watchdogMs: 50,
    minBackoffMs: 20,
    openStream: (opts) => {
      attempts++;
      queueMicrotask(() => opts.onStatus(200));
      return { abort() {} };
    },
  });

  try {
    stream.start();
    await sleep(15);
    assert.equal(stream.isConnected(), true);
    await sleep(90);
    assert.ok(disconnects >= 1, '看门狗超时应触发断开回调');
    assert.ok(attempts >= 2, '看门狗掐断后应自动重连');
  } finally {
    stream.stop();
  }
});
