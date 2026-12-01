'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const inject = require('./mac-scroll-inject.cjs');

test('computeAutoScrollDelta 与 splitScrollDelta：单步 60%-70% 向下滚动且分段总和精确', () => {
  const dy = inject.computeAutoScrollDelta(600);
  assert.ok(dy < 0, '向下滚动应为负值');
  assert.ok(Math.abs(dy) >= 360 && Math.abs(dy) <= 420, `expected 60%-70% of 600, got ${dy}`);

  const chunks = inject.splitScrollDelta(-390, 80);
  assert.ok(chunks.length >= 5);
  assert.ok(chunks.every((v) => v < 0 && Math.abs(v) <= 80));
  assert.equal(chunks.reduce((a, b) => a + b, 0), -390);
  assert.deepEqual(inject.splitScrollDelta(0), []);
});

test('createScrollInjector：非 macOS 一律不拉起进程', async () => {
  let spawned = 0;
  for (const platform of ['win32', 'linux']) {
    const ctrl = inject.createScrollInjector({
      platform,
      spawn: () => { spawned += 1; },
    });
    assert.equal((await ctrl.moveCursor({ x: 100, y: 100 })).ok, false);
    assert.equal((await ctrl.scrollAt({ x: 100, y: 100, dy: -200 })).ok, false);
    assert.equal(ctrl.isRunning(), false);
    ctrl.dispose();
  }
  assert.equal(spawned, 0);
});

test('createScrollInjector：macOS 复用单个常驻 osascript 子进程，收发 JSON 行并在 dispose 时干净退出', async () => {
  let spawnCount = 0;
  const sent = [];
  let stdinEnded = false;
  let lastProc = null;

  const fakeSpawn = (bin, args) => {
    spawnCount += 1;
    assert.equal(bin, inject.OSASCRIPT_BIN);
    assert.equal(args[0], '-l');
    assert.equal(args[1], 'JavaScript');
    assert.equal(args[2], '-e');
    assert.ok(args[3].includes('CGEventCreateScrollWheelEvent2'));
    assert.ok(args[3].includes('CGEventSetLocation'));
    assert.ok(args[3].includes('CGEventPost'));

    const proc = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      killed: false,
      exitCode: null,
      kill() { this.killed = true; this.exitCode = 0; },
      stdin: {
        write(chunk) {
          const msg = JSON.parse(String(chunk).trim());
          sent.push(msg);
          setImmediate(() => {
            proc.stdout.emit('data', JSON.stringify({ id: msg.id, ok: true }) + '\n');
            if (msg.op === 'quit') {
              proc.exitCode = 0;
              proc.emit('close', 0, null);
            }
          });
        },
        end() { stdinEnded = true; },
      },
    });
    lastProc = proc;
    setImmediate(() => proc.stdout.emit('data', JSON.stringify({ ready: true }) + '\n'));
    return proc;
  };

  const ctrl = inject.createScrollInjector({ platform: 'darwin', spawn: fakeSpawn, stepIntervalMs: 5 });
  assert.equal(ctrl.isRunning(), false);

  const m = await ctrl.moveCursor({ x: 420.4, y: 310.6 });
  assert.deepEqual(m, { ok: true });
  assert.equal(spawnCount, 1);
  assert.equal(ctrl.isRunning(), true);

  const s1 = await ctrl.scrollAt({ x: 420, y: 311, dy: -240 });
  const s2 = await ctrl.scrollAt({ x: 420, y: 311, dy: -240 });
  assert.deepEqual(s1, { ok: true });
  assert.deepEqual(s2, { ok: true });
  assert.equal(spawnCount, 1, '多步滚动必须复用同一常驻子进程');
  assert.equal(sent[0].op, 'move');
  assert.equal(sent[1].op, 'scroll');
  assert.equal(sent[1].deltas.reduce((a, b) => a + b, 0), -240);

  ctrl.dispose();
  assert.equal(stdinEnded, true);
  assert.equal(sent.at(-1).op, 'quit');
  assert.equal(ctrl.isRunning(), false);
  assert.ok(lastProc);
});
