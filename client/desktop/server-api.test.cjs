'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { OPS, buildServerApiRequest } = require('./server-api.cjs');

test('名单外的操作一律拒绝（包括原型链上的名字）', () => {
  for (const op of ['', 'admin.service.restart', 'toString', '__proto__', 'constructor', '../api/admin']) {
    assert.throws(() => buildServerApiRequest(op, {}), /not allowed/);
  }
});

test('请求体只留这个操作认的字段', () => {
  const r = buildServerApiRequest('claude.add', { token: 'sk-ant-oat01-x', label: 'A', admin: true, path: '/x' });
  assert.equal(r.method, 'POST');
  assert.equal(r.path, '/api/admin/claude-account/add');
  assert.deepEqual(r.body, { label: 'A', token: 'sk-ant-oat01-x' });
  assert.deepEqual(buildServerApiRequest('studio.importVertex', { anything: 1 }).body, {});
});

test('GET 不带请求体；查询参数只收短的安全字符串', () => {
  const r = buildServerApiRequest('codex.loginStatus', { flowId: 'f-12ab' });
  assert.equal(r.method, 'GET');
  assert.equal(r.path, '/api/codex/pool/login/status?flowId=f-12ab');
  assert.equal(r.body, undefined);
  assert.equal(buildServerApiRequest('agy.oauthStatus', { id: 'ao-1' }).path, '/api/agy/pool/oauth/status?id=ao-1');
  for (const bad of ['', 'a&b=1', 'x/../y', 'a b', 'x'.repeat(200)]) assert.throws(() => buildServerApiRequest('codex.loginStatus', { flowId: bad }));
});

test('名单里只有 /api/ 下的固定路径，没有服务启停这类动作', () => {
  for (const [op, [method, route]] of Object.entries(OPS)) {
    assert.ok(['GET', 'POST'].includes(method), op);
    assert.match(route, /^\/api\/[\w/-]+$/, op);
    assert.doesNotMatch(route, /service|restart|stop|delete|remove|uninstall|token\b/, op);
  }
});
