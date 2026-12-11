import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UPLOAD_CHUNK,
  SMALL_UPLOAD_TIMEOUT_MS,
  isRetryableUploadError,
  computeChunkTimeoutMs,
  uploadBlobSequential,
} from './uploadRetry.js';

function fakeBlob(size) {
  return {
    size,
    slice(start, end) {
      return fakeBlob(Math.max(0, Math.min(size, end) - Math.max(0, start)));
    },
  };
}

test('computeChunkTimeoutMs：默认小附件 30s 快速暴露超时，大文件或显式 timeout 保持原上限', () => {
  assert.equal(computeChunkTimeoutMs(200 * 1024), SMALL_UPLOAD_TIMEOUT_MS);
  assert.equal(computeChunkTimeoutMs(200 * 1024, { timeout: 600_000, explicitTimeout: true }), 600_000);
  assert.equal(computeChunkTimeoutMs(32 * 1024 * 1024), 120_000 + Math.ceil((32 * 1024 * 1024) / 50));
});

test('isRetryableUploadError：仅对超时/网络错误/408/429/502-504 重试，401/403/413/400 立刻失败', () => {
  assert.equal(isRetryableUploadError(Object.assign(new Error('timeout'), { code: 'timeout' })), true);
  assert.equal(isRetryableUploadError(Object.assign(new Error('network error'), { code: 'network' })), true);
  assert.equal(isRetryableUploadError(Object.assign(new Error('HTTP 503'), { status: 503 })), true);
  assert.equal(isRetryableUploadError(Object.assign(new Error('HTTP 429'), { status: 429 })), true);
  assert.equal(isRetryableUploadError(Object.assign(new Error('HTTP 401'), { status: 401 })), false);
  assert.equal(isRetryableUploadError(Object.assign(new Error('HTTP 413'), { status: 413 })), false);
  assert.equal(isRetryableUploadError(new Error('bad response')), false);
});

test('uploadBlobSequential：单段超时后换新 id 串行重试成功，且始终并发为 1', async () => {
  const calls = [];
  const sleeps = [];
  let idSeq = 0;
  let inflight = 0;
  let maxInflight = 0;
  let retryNotice = 0;

  const res = await uploadBlobSequential({
    blob: fakeBlob(512 * 1024),
    makeId: () => 'id-' + (++idSeq),
    sleep: async (ms) => { sleeps.push(ms); },
    onRetryableError: () => { retryNotice += 1; },
    sendPiece: async (req) => {
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      calls.push({ id: req.id, base: req.base, size: req.piece.size, last: req.last, timeoutMs: req.timeoutMs });
      try {
        if (calls.length === 1) throw Object.assign(new Error('timeout'), { code: 'timeout' });
        return { path: '/uploads/ok.png', name: 'ok.png' };
      } finally {
        inflight -= 1;
      }
    },
  });

  assert.deepEqual(res, { path: '/uploads/ok.png', name: 'ok.png' });
  assert.equal(maxInflight, 1, '绝不增加并发');
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].id, calls[1].id, '重试必须换新 id，防止服务端 append 写重');
  assert.equal(calls[0].timeoutMs, SMALL_UPLOAD_TIMEOUT_MS);
  assert.deepEqual(sleeps, [600]);
  assert.equal(retryNotice, 1);
});

test('uploadBlobSequential：多分段第 2 段网络失败时换新 id 从第 0 字节重传（零损坏）；>128MB 中途失败不盲目整文件重传', async () => {
  // 1. 70MB（3 段）：第 2 段报 502 → 换新 id 从 0 重传整份并成功
  const calls70 = [];
  let id70 = 0;
  let failedOnce = false;
  const r70 = await uploadBlobSequential({
    blob: fakeBlob(70 * 1024 * 1024),
    chunkSize: UPLOAD_CHUNK,
    makeId: () => 'm-' + (++id70),
    sleep: async () => {},
    sendPiece: async (req) => {
      calls70.push({ id: req.id, base: req.base, last: req.last });
      if (!failedOnce && req.base > 0) {
        failedOnce = true;
        throw Object.assign(new Error('HTTP 502'), { status: 502 });
      }
      return req.last ? { path: '/uploads/v.mp4', name: 'v.mp4' } : { ok: true };
    },
  });
  assert.equal(r70.name, 'v.mp4');
  assert.deepEqual(calls70, [
    { id: 'm-1', base: 0, last: false },
    { id: 'm-1', base: UPLOAD_CHUNK, last: false },
    { id: 'm-2', base: 0, last: false },
    { id: 'm-2', base: UPLOAD_CHUNK, last: false },
    { id: 'm-2', base: UPLOAD_CHUNK * 2, last: true },
  ]);

  // 2. 200MB（>128MB）：第 2 段失败直接抛错，不盲目重传整份大文件
  const calls200 = [];
  await assert.rejects(
    uploadBlobSequential({
      blob: fakeBlob(200 * 1024 * 1024),
      chunkSize: UPLOAD_CHUNK,
      makeId: () => 'big-1',
      sleep: async () => {},
      sendPiece: async (req) => {
        calls200.push(req.base);
        if (req.base > 0) throw Object.assign(new Error('timeout'), { code: 'timeout' });
        return { ok: true };
      },
    }),
    /timeout/,
  );
  assert.deepEqual(calls200, [0, UPLOAD_CHUNK]);

  // 3. 413 不可重试错误立刻失败
  let attempts413 = 0;
  await assert.rejects(
    uploadBlobSequential({
      blob: fakeBlob(1024),
      sleep: async () => {},
      sendPiece: async () => {
        attempts413 += 1;
        throw Object.assign(new Error('HTTP 413'), { status: 413 });
      },
    }),
    /HTTP 413/,
  );
  assert.equal(attempts413, 1);
});
