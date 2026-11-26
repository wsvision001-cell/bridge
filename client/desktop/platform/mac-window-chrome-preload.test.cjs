'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { keepLast, MOUNT_MAX_MOVES, MOUNT_WINDOW_MS } = require('./mac-window-chrome-preload.cjs');

// 极简假 DOM：只有 appendChild / parentNode / lastElementChild
function node(name) { return { name, parentNode: null }; }
function fakeHtml(...names) {
  const html = {
    children: [],
    get lastElementChild() { return html.children.at(-1) || null; },
    appendChild(n) {
      if (n.parentNode) n.parentNode.children.splice(n.parentNode.children.indexOf(n), 1);
      html.children.push(n);
      n.parentNode = html;
      return n;
    },
  };
  for (const n of names) html.appendChild(node(n));
  return html;
}

test('在沙箱外 require 不跑渲染端逻辑（没有 --bridge-wco），只导出纯函数', () => {
  assert.equal(typeof keepLast, 'function');
  assert.ok(MOUNT_MAX_MOVES > 1);
  assert.ok(MOUNT_WINDOW_MS > 0);
});

test('keepLast：没挂上就挂到最后；已经是最后一个不动', () => {
  const html = fakeHtml('head', 'body');
  const host = node('controls');
  const moves = [];
  assert.equal(keepLast({ html, host, moves, now: 0 }), 'moved');
  assert.equal(html.lastElementChild, host);
  assert.equal(keepLast({ html, host, moves, now: 1 }), 'ok');
  assert.equal(moves.length, 1);
});

test('keepLast：后来追加到 <html> 末尾的节点（入场覆盖层）盖住三键时挪回最后', () => {
  const html = fakeHtml('head', 'body');
  const host = node('controls');
  const moves = [];
  keepLast({ html, host, moves, now: 0 });
  html.appendChild(node('boot-cover'));
  assert.notEqual(html.lastElementChild, host);
  assert.equal(keepLast({ html, host, moves, now: 5 }), 'moved');
  assert.equal(html.lastElementChild, host);
  assert.deepEqual(html.children.map((n) => n.name), ['head', 'body', 'boot-cover', 'controls']);
});

test('keepLast：另一个节点也抢着当最后一个时会收敛（同一时间窗里挪的次数有上限），过了时间窗再争', () => {
  const html = fakeHtml('head', 'body');
  const host = node('controls');
  const rival = node('rival');
  const moves = [];
  // 模拟两边的 MutationObserver 互相触发：每次 host 挪完，对方立刻再挪到后面
  let rounds = 0;
  let verdict = '';
  for (; rounds < 1000; rounds += 1) {
    verdict = keepLast({ html, host, moves, now: 100 });
    if (verdict !== 'moved') break;
    html.appendChild(rival);
  }
  assert.equal(verdict, 'yield');
  assert.equal(rounds, MOUNT_MAX_MOVES, '挪满上限就停，不会死循环');
  assert.equal(keepLast({ html, host, moves, now: 100 + MOUNT_WINDOW_MS - 1 }), 'yield');
  assert.equal(keepLast({ html, host, moves, now: 100 + MOUNT_WINDOW_MS }), 'moved', '时间窗过了再争一次');
});

test('keepLast：没有 <html> 时什么都不做', () => {
  assert.equal(keepLast({ html: null, host: node('x'), moves: [], now: 0 }), 'ok');
});
