'use strict';
// 向导「分页」一步代调本机服务端的白名单（server:api，main.cjs 用本机服务端的管理员令牌走回环）。
// 页面是 file:// 本地页，拿不到令牌，也不能跨源请求 127.0.0.1：它只能报一个操作名 + 参数，这里翻成固定的方法与路径，
// 参数只留每个操作认的那几个字段（其余丢掉），查询参数只收短字符串。名单外的操作一律拒绝。
// 接口出处见 C:\Users\you\claude-bridge：src/routes/modules.mjs、admin.mjs、model-hub.mjs、vertex-credentials.mjs，
// modules/codex/server/routes/pool.mjs、modules/agy/server/routes/agy-pool.mjs、modules/studio。

// op → [方法, 路径, 请求体字段, 查询参数]
const OPS = Object.freeze({
  // 扩展中心：装没装、安装进度（job）、装（异步，回 started 时去轮询列表）
  'modules.list': ['GET', '/api/modules'],
  'modules.install': ['POST', '/api/modules/install', ['id']],
  // 各 agent 的启用与认证概况（studio 的 authed = 有启用中的媒体服务）
  'agents.list': ['GET', '/api/agents'],
  // Claude 订阅号池
  'claude.accounts': ['GET', '/api/admin/claude-accounts'],
  'claude.add': ['POST', '/api/admin/claude-account/add', ['label', 'token', 'plan']],
  'claude.active': ['POST', '/api/admin/claude-account/active', ['id']],
  // Codex：ChatGPT 设备码登录
  'codex.pool': ['GET', '/api/codex/pool'],
  'codex.loginStart': ['POST', '/api/codex/pool/login/start', ['label']],
  'codex.loginStatus': ['GET', '/api/codex/pool/login/status', [], ['flowId']],
  'codex.loginCancel': ['POST', '/api/codex/pool/login/cancel', ['flowId']],
  // Antigravity：Google 登录（oauth 模式自己收回调；cli 模式要把回调地址粘回来 finish）
  'agy.pool': ['GET', '/api/agy/pool'],
  'agy.oauthStart': ['POST', '/api/agy/pool/oauth/start', ['label']],
  'agy.oauthStatus': ['GET', '/api/agy/pool/oauth/status', [], ['id']],
  'agy.oauthFinish': ['POST', '/api/agy/pool/oauth/finish', ['flowId', 'input']],
  'agy.oauthCancel': ['POST', '/api/agy/pool/oauth/cancel', ['flowId']],
  // dimensio：模型中心识别一家服务、建服务并把文本模型分给 dimensio
  'hub.get': ['GET', '/api/model-hub'],
  'hub.detect': ['POST', '/api/model-hub/detect', ['draft']],
  'hub.create': ['POST', '/api/model-hub/create', ['name', 'baseUrl', 'kind', 'authStyle', 'headers', 'useProxy', 'key', 'catalog', 'assign', 'media']],
  // Media Studio：Gemini API Key 或服务账号 JSON，存完导入成媒体服务
  'vertex.set': ['POST', '/api/vertex/credentials', ['credentials', 'project', 'apiKey', 'test']],
  'studio.importVertex': ['POST', '/api/studio/providers/import-vertex', []],
});

// 回 { method, path, body } ；名单外 / 参数不对抛错
function buildServerApiRequest(op, payload) {
  const spec = Object.prototype.hasOwnProperty.call(OPS, op) ? OPS[op] : null;
  if (!spec) throw new Error('not allowed');
  const [method, route, fields = [], query = []] = spec;
  const src = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const qs = new URLSearchParams();
  for (const k of query) {
    const v = String(src[k] ?? '');
    if (!v || v.length > 128 || !/^[\w.:-]+$/.test(v)) throw new Error('bad ' + k);
    qs.set(k, v);
  }
  const body = {};
  for (const k of fields) if (src[k] !== undefined) body[k] = src[k];
  return { method, path: route + (query.length ? '?' + qs.toString() : ''), body: method === 'POST' ? body : undefined };
}

module.exports = { OPS, buildServerApiRequest };
