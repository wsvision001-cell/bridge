'use strict';

// 设备服务：连上设备通道、按档位放行 / 弹窗 / 拒绝、各类 op 的执行与回传、令牌被吊销时的处理。
// 起一个最小的假服务端（与 bridge 的 /api/device/stream + /api/device/result 同一协议）。
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDeviceAgent } = require('./device-agent.cjs');

function fakeServer({ token = 'tok-' + 'x'.repeat(30), revoked = false } = {}) {
  const pending = new Map();
  let sse = null;
  let seq = 0;
  let attachedInfo = null;
  const server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization || '';
    if (auth !== 'Bearer ' + token || revoked) { res.writeHead(401); return res.end('{}'); }
    if (req.url === '/api/device/stream') {
      attachedInfo = JSON.parse(Buffer.from(String(req.headers['x-bridge-client'] || ''), 'base64url').toString('utf8') || '{}');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': attached\n\n');
      sse = res;
      req.on('close', () => { if (sse === res) sse = null; });
      return;
    }
    if (req.url === '/api/device/result' && req.method === 'POST') {
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw);
      const p = pending.get(body.opId);
      // 与 bridge 一致：不认识的 opId（已结束 / 被撤掉）回 404
      if (!p) { res.writeHead(404); return res.end('{}'); }
      if (body.partial) { try { p.onChunk?.(body.chunk); } catch {} }
      else { pending.delete(body.opId); p.resolve(body); }
      res.writeHead(200); return res.end('{"ok":true}');
    }
    res.writeHead(404); res.end();
  });
  return {
    token,
    server,
    get info() { return attachedInfo; },
    connected: () => Boolean(sse),
    async listen() { await new Promise((r) => server.listen(0, '127.0.0.1', r)); return 'http://127.0.0.1:' + server.address().port; },
    send(op, args = {}, meta = { by: 'claude', session: 's-1', title: '测试会话' }, { onChunk = null, timeoutMs = 8000, opId = 'op-' + (++seq) } = {}) {
      return new Promise((resolve, reject) => {
        if (!sse) { reject(new Error('device offline')); return; }
        const timer = setTimeout(() => { if (pending.delete(opId)) reject(new Error('timeout ' + op)); }, timeoutMs);
        timer.unref?.();
        pending.set(opId, { resolve: (b) => { clearTimeout(timer); resolve(b); }, onChunk });
        sse.write('data: ' + JSON.stringify({ opId, op, args, meta }) + '\n\n');
      });
    },
    /** 撤掉一个在途 op（模拟访问方断开）：之后设备对它的回传一律 404 */
    cancel(opId) { pending.delete(opId); },
    close() { try { sse?.end(); } catch {} server.closeAllConnections?.(); server.close(); },
  };
}

async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 20)); }
  return false;
}

function makeAgent(srv, origin, over = {}) {
  let tier = over.tier || 'observe';
  const calls = { consent: [], desktop: [], revoked: 0, tierSet: [] };
  const agent = createDeviceAgent({
    log: () => {},
    fetch: (url, init) => fetch(url, init),
    getLink: () => ({ origin, token: srv.token, deviceId: 'd-test' }),
    getTier: () => tier,
    setTier: (m) => { tier = m; calls.tierSet.push(m); },
    clientInfo: () => ({ version: '9.9.9', machineId: 'mid' }),
    runDesktop: async (action, args, who) => { calls.desktop.push({ action, args, who }); return { ok: true, action }; },
    runBrowser: async (args) => ({ mcp: { content: [{ type: 'text', text: 'browsed ' + args.action }] } }),
    consent: async (req) => { calls.consent.push(req); return over.answer ? over.answer(req) : 'deny'; },
    trash: async (p) => fs.rmSync(p, { force: true, recursive: true }),
    onRevoked: () => { calls.revoked++; },
    ...over.deps,
  });
  return { agent, calls, setTier: (m) => { tier = m; } };
}

test('连上设备通道并自报档位与能力；observe 档看屏幕直接放行、要动手先问人', async () => {
  const srv = fakeServer();
  const origin = await srv.listen();
  const { agent, calls } = makeAgent(srv, origin, { answer: (req) => (req.op === 'shell' ? 'session' : 'deny') });
  try {
    agent.start();
    assert.ok(await until(() => srv.connected()), '应当挂上 SSE');
    assert.equal(srv.info.tier, 'observe');
    assert.ok(srv.info.caps.includes('fs.chunk'));
    assert.equal(srv.info.machineId, 'mid');

    const shot = await srv.send('desktop', { action: 'screenshot' });
    assert.equal(shot.ok, true);
    assert.equal(calls.desktop[0].action, 'screenshot');
    assert.equal(calls.consent.length, 0, '观察类动作不弹窗');

    // 点击：observe 档 → 弹窗，用户拒绝 → agent 收到说明
    const click = await srv.send('desktop', { action: 'click', x: 1, y: 2 });
    assert.equal(click.ok, false);
    assert.match(click.error, /拒绝/);
    assert.equal(calls.consent.length, 1);
    assert.equal(calls.consent[0].who.title, '测试会话');

    // shell：用户点「本会话允许」→ 执行；同一会话第二次不再问
    const cmd = process.platform === 'win32' ? 'Write-Output hi' : 'echo hi';
    const r1 = await srv.send('shell', { command: cmd });
    assert.equal(r1.ok, true, r1.error);
    assert.match(r1.result.stdout, /hi/);
    const before = calls.consent.length;
    const r2 = await srv.send('shell', { command: cmd });
    assert.equal(r2.ok, true);
    assert.equal(calls.consent.length, before, '本会话已允许，不再问');
    // 别的会话还要问
    const other = await srv.send('shell', { command: cmd }, { by: 'claude', session: 's-2' });
    assert.equal(other.ok, true);
    assert.equal(calls.consent.length, before + 1);
  } finally { agent.stop(); srv.close(); }
});

test('shell（Windows）：中文输出不乱码——PowerShell 自己的输出、错误流、原生程序的输出都是 UTF-8', async (t) => {
  if (process.platform !== 'win32') { t.skip('只在 Windows 上跑 PowerShell'); return; }
  const srv = fakeServer();
  const origin = await srv.listen();
  const { agent } = makeAgent(srv, origin, { tier: 'control' });
  try {
    agent.start();
    assert.ok(await until(() => srv.connected()));
    const r = await srv.send('shell', { command: "Write-Output '中文输出'; cmd /c echo 原生中文; Write-Error '错误中文'" }, undefined, { timeoutMs: 30_000 });
    assert.equal(r.ok, true, r.error);
    assert.match(r.result.stdout, /中文输出/);
    assert.match(r.result.stdout, /原生中文/);
    assert.match(r.result.stderr, /错误中文/);
    assert.doesNotMatch(r.result.stderr, /CLIXML/, '错误流是纯文本');
    assert.doesNotMatch(r.result.stdout + r.result.stderr, /�/);
    const wide = await srv.send('shell', { command: "param($text='测试宽表')\n[pscustomobject]@{('A'*150)=$text} | Format-List" });
    assert.match(wide.result.stdout, /A{150}\s*:\s*测试宽表/);
  } finally { agent.stop(); srv.close(); }
});

test('Web Bridge：有 listBrowsers 才报 webbridge 能力；内置浏览器 observe 档直接放行，用户自己的浏览器先问人', async () => {
  const srv = fakeServer();
  const origin = await srv.listen();
  const seen = [];
  const { agent, calls } = makeAgent(srv, origin, {
    answer: () => 'deny',
    deps: {
      listBrowsers: async () => ({ browsers: [{ short: 'a1b2c3d4', label: '工作 Edge' }], listening: true }),
      runBrowser: async (args) => { seen.push(args); return { mcp: { content: [{ type: 'text', text: 'browsed ' + args.action }] } }; },
    },
  });
  try {
    agent.start();
    assert.ok(await until(() => srv.connected()));
    assert.ok(srv.info.caps.includes('webbridge'));
    const list = await srv.send('browsers', {});
    assert.equal(list.ok, true, list.error);
    assert.equal(list.result.browsers[0].label, '工作 Edge');
    const builtin = await srv.send('browser', { action: 'read_page' });
    assert.equal(builtin.ok, true);
    assert.equal(calls.consent.length, 0, '内置浏览器不弹窗');
    const mine = await srv.send('browser', { action: 'read_page', browser: '工作' });
    assert.equal(mine.ok, false);
    assert.match(mine.error, /拒绝/);
    assert.equal(calls.consent.length, 1, '用户自己的浏览器在 observe 档要先问');
    assert.match(calls.consent[0].label, /你的浏览器「工作」/);
    assert.equal(seen.length, 1, '被拒的那一步没有落到浏览器上');
  } finally { agent.stop(); srv.close(); }
});

test('Web Bridge：设备通道向浏览器转发会话查询和释放参数', async () => {
  const srv = fakeServer();
  const origin = await srv.listen();
  const requests = [];
  const { agent } = makeAgent(srv, origin, {
    deps: { listBrowsers: async (args) => { requests.push(args); return {}; } },
  });
  try {
    agent.start();
    assert.ok(await until(() => srv.connected()));
    assert.equal((await srv.send('browsers', { owners: true })).ok, true);
    assert.equal((await srv.send('browsers', { release: ['session-a'] })).ok, true);
    assert.deepEqual(requests, [{ owners: true }, { release: ['session-a'] }]);
  } finally { agent.stop(); srv.close(); }
});

test('没有 listBrowsers（老壳 / 测试替身）就不报 webbridge，browsers op 说明要更新', async () => {
  const srv = fakeServer();
  const origin = await srv.listen();
  const { agent } = makeAgent(srv, origin, {});
  try {
    agent.start();
    assert.ok(await until(() => srv.connected()));
    assert.ok(!srv.info.caps.includes('webbridge'));
    const r = await srv.send('browsers', {});
    assert.equal(r.ok, false);
    assert.match(r.error, /更新桌面客户端/);
  } finally { agent.stop(); srv.close(); }
});

test('「一直允许」把档位改成控制；control 档不再弹窗', async () => {
  const srv = fakeServer();
  const origin = await srv.listen();
  const { agent, calls } = makeAgent(srv, origin, { answer: () => 'always' });
  try {
    agent.start();
    assert.ok(await until(() => srv.connected()));
    const r = await srv.send('desktop', { action: 'type', text: 'x' });
    assert.equal(r.ok, true);
    assert.deepEqual(calls.tierSet, ['control']);
    const again = await srv.send('desktop', { action: 'key', keys: 'Enter' });
    assert.equal(again.ok, true);
    assert.equal(calls.consent.length, 1);
  } finally { agent.stop(); srv.close(); }
});

test('文件：分块读写、列目录、移动、删除进回收站（这里用注入的删除）', async () => {
  const srv = fakeServer();
  const origin = await srv.listen();
  const { agent } = makeAgent(srv, origin, { tier: 'control' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-dev-'));
  try {
    agent.start();
    assert.ok(await until(() => srv.connected()));
    const f = path.join(dir, 'a', 'b.txt');
    const w = await srv.send('fs.write', { path: f, content: 'hello ', encoding: 'utf8' });
    assert.equal(w.ok, true, w.error);
    await srv.send('fs.write', { path: f, content: Buffer.from('world').toString('base64'), encoding: 'base64', append: true });
    const all = await srv.send('fs.read', { path: f });
    assert.equal(all.result.content, 'hello world');
    const part = await srv.send('fs.read', { path: f, offset: 6, length: 3, encoding: 'utf8' });
    assert.equal(part.result.content, 'wor');
    assert.equal(part.result.eof, false);
    const tail = await srv.send('fs.read', { path: f, offset: 9, length: 100 });
    assert.equal(tail.result.eof, true);
    const st = await srv.send('fs.stat', { path: f });
    assert.equal(st.result.size, 11);
    const ls = await srv.send('fs.list', { path: path.join(dir, 'a') });
    assert.deepEqual(ls.result.entries.map((e) => e.name), ['b.txt']);
    const mv = await srv.send('fs.move', { path: f, to: path.join(dir, 'c.txt') });
    assert.equal(mv.ok, true);
    assert.ok(fs.existsSync(path.join(dir, 'c.txt')));
    const del = await srv.send('fs.delete', { path: path.join(dir, 'c.txt') });
    assert.equal(del.result.trashed, true);
    assert.ok(!fs.existsSync(path.join(dir, 'c.txt')));
    // 相对路径一律拒（设备上的路径必须是绝对的）
    const rel = await srv.send('fs.read', { path: 'relative.txt' });
    assert.equal(rel.ok, false);
    assert.match(rel.error, /绝对路径/);
  } finally { agent.stop(); srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('搜文件内容（fs.grep）：按正则逐行、include 限文件名、跳过 node_modules 与二进制、单个文件也能搜、匹配到顶截断', async () => {
  const srv = fakeServer();
  const origin = await srv.listen();
  const { agent } = makeAgent(srv, origin, { tier: 'control' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-grep-'));
  try {
    const put = (rel, body) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); return p; };
    put('src/a.ts', 'const x = 1;\r\nexport function Foo() {}\n');
    put('src/b.mjs', 'function foo() {}\n');
    put('src/c.md', 'foo in docs\n');
    put('node_modules/pkg/index.js', 'function foo() {}\n');
    put('bin.dat', Buffer.from([0x66, 0x6f, 0x6f, 0, 1, 2]));
    agent.start();
    assert.ok(await until(() => srv.connected()));
    const all = await srv.send('fs.grep', { path: dir, pattern: 'function\\s+foo', ignoreCase: true });
    assert.equal(all.ok, true, all.error);
    const hits = all.result.matches.map((m) => `${m.file.split(path.sep).join('/')}:${m.line}`).sort();
    assert.deepEqual(hits, ['src/a.ts:2', 'src/b.mjs:1']);
    assert.equal(all.result.skipped >= 1, true);   // bin.dat
    const inc = await srv.send('fs.grep', { path: dir, pattern: 'foo', include: '*.{ts,md}' });
    assert.deepEqual(inc.result.matches.map((m) => path.basename(m.file)).sort(), ['c.md']);
    const one = await srv.send('fs.grep', { path: path.join(dir, 'src', 'a.ts'), pattern: 'const' });
    assert.deepEqual(one.result.matches, [{ file: 'a.ts', line: 1, text: 'const x = 1;' }]);
    put('many.txt', Array.from({ length: 600 }, () => 'hit').join('\n'));
    const many = await srv.send('fs.grep', { path: path.join(dir, 'many.txt'), pattern: 'hit' });
    assert.equal(many.result.matches.length, 500);
    assert.equal(many.result.truncated, true);
    const bad = await srv.send('fs.grep', { path: dir, pattern: '(' });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /正则/);
  } finally { agent.stop(); srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('浏览器动作走注入的 runBrowser；uia_action 的子动作从 uiaAction 换回 action', async () => {
  const srv = fakeServer();
  const origin = await srv.listen();
  const { agent, calls } = makeAgent(srv, origin, { tier: 'control' });
  try {
    agent.start();
    assert.ok(await until(() => srv.connected()));
    const b = await srv.send('browser', { action: 'navigate', url: 'https://example.com' });
    assert.equal(b.result.mcp.content[0].text, 'browsed navigate');
    await srv.send('desktop', { action: 'uia_action', uiaAction: 'invoke', ref: 3 });
    const last = calls.desktop.at(-1);
    assert.equal(last.action, 'uia_action');
    assert.equal(last.args.action, 'invoke');
  } finally { agent.stop(); srv.close(); }
});

test('档位关闭：不连接；令牌被吊销：通知壳并停止重连', async () => {
  const srv = fakeServer();
  const origin = await srv.listen();
  const off = makeAgent(srv, origin, { tier: 'off' });
  off.agent.start();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(srv.connected(), false);
  off.agent.stop();
  srv.close();

  const bad = fakeServer({ revoked: true });
  const origin2 = await bad.listen();
  const r = makeAgent(bad, origin2);
  try {
    r.agent.start();
    assert.ok(await until(() => r.calls.revoked === 1), '应通知令牌失效');
    assert.match(r.agent.status().error, /失效/);
  } finally { r.agent.stop(); bad.close(); }
});

// 假 PTY：记录写入与尺寸，write 原样回显；kill 触发退出
function fakePtyFactory() {
  const made = [];
  const spawnPty = (file, args, opts) => {
    const dataCbs = [], exitCbs = [];
    const p = {
      file, args, opts, pid: 0, writes: [], sizes: [], killed: false,
      onData: (cb) => dataCbs.push(cb),
      onExit: (cb) => exitCbs.push(cb),
      emit: (d) => dataCbs.forEach((cb) => cb(d)),
      write(d) { this.writes.push(d); this.emit('echo:' + d); },
      resize(c, r) { this.sizes.push([c, r]); },
      kill() { if (this.killed) return; this.killed = true; setTimeout(() => exitCbs.forEach((cb) => cb({ exitCode: 7 })), 5); },
    };
    made.push(p);
    return p;
  };
  return { spawnPty, made };
}

test('终端：开壳流式回传、打字回显、改尺寸；同 key 再开不重开 shell，旧流结束、新流先补快照；kill 后带退出码结束', async () => {
  const srv = fakeServer();
  const origin = await srv.listen();
  const pf = fakePtyFactory();
  // observe 档：开终端要问一次（本会话允许），之后打字不再问
  const { agent, calls } = makeAgent(srv, origin, { answer: () => 'session', deps: { spawnPty: pf.spawnPty } });
  try {
    agent.start();
    assert.ok(await until(() => srv.connected()));
    assert.ok(srv.info.caps.includes('pty'), '有 node-pty 时自报 pty 能力');
    const meta = { by: 'user', session: 'terminal', title: '终端' };
    const got1 = [];
    const open1 = srv.send('pty.open', { key: 'main', cols: 90, rows: 20 }, meta, { onChunk: (c) => got1.push(c), timeoutMs: 20000 });
    assert.ok(await until(() => pf.made.length === 1));
    assert.equal(pf.made[0].opts.cols, 90);
    pf.made[0].emit('PS C:\\> ');
    assert.ok(await until(() => got1.some((c) => c.type === 'data' && c.d.includes('PS C:'))), '输出应流式回传');
    const w = await srv.send('pty.write', { key: 'main', d: 'dir\r' }, meta);
    assert.equal(w.ok, true, w.error);
    assert.deepEqual(pf.made[0].writes, ['dir\r']);
    assert.ok(await until(() => got1.some((c) => c.type === 'data' && c.d.includes('echo:dir'))));
    await srv.send('pty.resize', { key: 'main', cols: 120, rows: 40 }, meta);
    assert.deepEqual(pf.made[0].sizes.at(-1), [120, 40]);
    assert.equal(calls.consent.length, 1, '只在开终端时问一次');

    // 服务端重连：同 key 再开 → 旧流以 replaced 结束，新流先来快照，shell 没重开
    const got2 = [];
    const open2 = srv.send('pty.open', { key: 'main', cols: 120, rows: 40 }, meta, { onChunk: (c) => got2.push(c), timeoutMs: 20000 });
    const r1 = await open1;
    assert.equal(r1.ok, true);
    assert.deepEqual(r1.result, { replaced: true });
    assert.ok(await until(() => got2.length > 0));
    assert.equal(got2[0].type, 'snapshot');
    assert.match(got2[0].d, /PS C:.*echo:dir/s);
    assert.equal(pf.made.length, 1, '不应重开 shell');

    await srv.send('pty.kill', { key: 'main' }, meta);
    const r2 = await open2;
    assert.equal(r2.ok, true);
    assert.equal(r2.result.exitCode, 7);
    assert.equal(agent.terminals(), 0);
    const gone = await srv.send('pty.write', { key: 'main', d: 'x' }, meta);
    assert.equal(gone.ok, false);
    assert.match(gone.error, /已结束/);
  } finally { agent.stop(); agent.dispose(); srv.close(); }
});

test('终端（非 Windows）：退出时 killTree 同步整组发 HUP 再硬杀，不等 2 秒的计时器', async () => {
  const srv = fakeServer();
  const origin = await srv.listen();
  const pf = fakePtyFactory();
  const { agent } = makeAgent(srv, origin, { answer: () => 'session', deps: { spawnPty: pf.spawnPty } });
  const realKill = process.kill;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const sent = [];
  try {
    agent.start();
    assert.ok(await until(() => srv.connected()));
    srv.send('pty.open', { key: 'main' }, { by: 'user', session: 'terminal', title: '终端' }, { onChunk: () => {}, timeoutMs: 20000 }).catch(() => {});
    assert.ok(await until(() => pf.made.length === 1));
    pf.made[0].pid = 4242;
    // 只在这一小段同步代码里把平台说成 darwin、把 process.kill 换成记录器
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    process.kill = (pid, sig) => { sent.push([pid, sig]); };
    agent.dispose();
    process.kill = realKill;
    Object.defineProperty(process, 'platform', platform);
    assert.deepEqual(sent, [[-4242, 'SIGHUP'], [-4242, 'SIGKILL']], '同步发出：整组 HUP + 整组 KILL');
  } finally {
    process.kill = realKill;
    Object.defineProperty(process, 'platform', platform);
    agent.stop(); srv.close();
  }
});

test('终端：没有 node-pty 时不报 pty 能力、开终端给出明确原因；断开设备通道时收掉所有终端', async () => {
  const srv = fakeServer();
  const origin = await srv.listen();
  const bare = makeAgent(srv, origin, { tier: 'control' });
  try {
    bare.agent.start();
    assert.ok(await until(() => srv.connected()));
    assert.ok(!srv.info.caps.includes('pty'));
    const r = await srv.send('pty.open', { key: 'main' });
    assert.equal(r.ok, false);
    assert.match(r.error, /node-pty/);
  } finally { bare.agent.stop(); bare.agent.dispose(); srv.close(); }

  const srv2 = fakeServer();
  const origin2 = await srv2.listen();
  const pf = fakePtyFactory();
  const a = makeAgent(srv2, origin2, { tier: 'control', deps: { spawnPty: pf.spawnPty } });
  try {
    a.agent.start();
    assert.ok(await until(() => srv2.connected()));
    srv2.send('pty.open', { key: 'k1' }, undefined, { timeoutMs: 20000 }).catch(() => {});
    srv2.send('pty.open', { key: 'k2' }, undefined, { timeoutMs: 20000 }).catch(() => {});
    assert.ok(await until(() => pf.made.length === 2));
    a.agent.stop('急停');
    assert.ok(pf.made.every((p) => p.killed), '急停应收掉全部终端');
  } finally { a.agent.stop(); a.agent.dispose(); srv2.close(); }
});

test('真 node-pty（能加载到时）：开 shell、执行一条命令、看到输出、退出', async (t) => {
  let pty = null;
  for (const p of [process.env.BRIDGE_NODE_PTY, 'node-pty', path.resolve(__dirname, '..', '..', '..', 'claude-bridge-vps', 'node_modules', 'node-pty'), 'C:\\Users\\you\\claude-bridge\\node_modules\\node-pty']) {
    if (!p) continue;
    try { pty = require(p); break; } catch {}
  }
  if (!pty) { t.skip('这台机器上找不到 node-pty'); return; }
  const srv = fakeServer();
  const origin = await srv.listen();
  const { agent } = makeAgent(srv, origin, { tier: 'control', deps: { spawnPty: (f, a, o) => pty.spawn(f, a, o) } });
  try {
    agent.start();
    assert.ok(await until(() => srv.connected()));
    let out = '';
    const open = srv.send('pty.open', { key: 'real', cols: 100, rows: 30, cwd: os.tmpdir() }, undefined, { onChunk: (c) => { if (c.type === 'data') out += c.d; }, timeoutMs: 30000 });
    const marker = 'bridge-pty-' + Date.now();
    await until(() => out.length > 0, 8000);
    await srv.send('pty.write', { key: 'real', d: `echo ${marker}\r` });
    // 命令行回显一次、输出再一次：出现两次才算真执行了
    assert.ok(await until(() => out.split(marker).length > 2, 10000), '应看到命令输出：' + JSON.stringify(out.slice(-300)));
    await srv.send('pty.write', { key: 'real', d: 'exit\r' });
    const r = await open;
    assert.equal(r.ok, true, r.error);
    assert.equal(typeof r.result.exitCode, 'number');
  } finally { agent.stop(); agent.dispose(); srv.close(); }
});

test('端口转发：只打本机回环，流式回传头和体；POST 带体；端口没服务给人话；访问方断开（回传 404）就掐掉本机请求', async () => {
  let sseClosed = false;
  const local = http.createServer(async (req, res) => {
    if (req.url === '/hello') { res.writeHead(200, { 'Content-Type': 'text/plain', 'X-Up': '1' }); res.write('hel'); setTimeout(() => res.end('lo'), 60); return; }
    if (req.url === '/echo') { let raw = ''; for await (const c of req) raw += c; res.writeHead(201, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ host: req.headers.host, method: req.method, body: raw })); return; }
    if (req.url === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const iv = setInterval(() => res.write('data: tick\n\n'), 30);
      res.on('close', () => { clearInterval(iv); sseClosed = true; });
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => local.listen(0, '127.0.0.1', r));
  const port = local.address().port;
  const srv = fakeServer();
  const origin = await srv.listen();
  const { agent } = makeAgent(srv, origin, { tier: 'control' });
  try {
    agent.start();
    assert.ok(await until(() => srv.connected()));
    assert.ok(srv.info.caps.includes('http'));
    const chunks = [];
    const r = await srv.send('http.request', { port, method: 'GET', path: '/hello', headers: { 'X-Test': 'y', Connection: 'keep-alive' } }, undefined, { onChunk: (c) => chunks.push(c) });
    assert.equal(r.ok, true, r.error);
    assert.equal(chunks[0].type, 'head');
    assert.equal(chunks[0].status, 200);
    assert.equal(chunks[0].headers['x-up'], '1');
    const body = Buffer.concat(chunks.filter((c) => c.type === 'body').map((c) => Buffer.from(c.b64, 'base64'))).toString();
    assert.equal(body, 'hello');
    assert.equal(r.result.bytes, 5);

    const echoed = [];
    const r2 = await srv.send('http.request', { port, method: 'POST', path: '/echo', body: Buffer.from('{"a":1}').toString('base64'), headers: { 'content-type': 'application/json' } }, undefined, { onChunk: (c) => echoed.push(c) });
    assert.equal(r2.ok, true, r2.error);
    assert.equal(echoed[0].status, 201);
    const ej = JSON.parse(Buffer.concat(echoed.filter((c) => c.type === 'body').map((c) => Buffer.from(c.b64, 'base64'))).toString());
    assert.deepEqual(ej, { host: `localhost:${port}`, method: 'POST', body: '{"a":1}' });

    // 关掉的端口
    const dead = http.createServer(); await new Promise((r) => dead.listen(0, '127.0.0.1', r));
    const deadPort = dead.address().port; await new Promise((r) => dead.close(r));
    const r3 = await srv.send('http.request', { port: deadPort, path: '/' });
    assert.equal(r3.ok, false);
    assert.match(r3.error, /没有服务在监听/);
    // 非法参数
    assert.match((await srv.send('http.request', { port: 0, path: '/' })).error, /端口/);
    assert.match((await srv.send('http.request', { port, path: 'http://evil/' })).error, /path/);

    // SSE：收到几块后服务端撤掉这个 op → 设备下一块回传拿到 404 → 掐掉本机请求
    const ticks = [];
    const opId = 'op-sse';
    srv.send('http.request', { port, path: '/events' }, undefined, { opId, onChunk: (c) => ticks.push(c), timeoutMs: 20000 }).catch(() => {});
    assert.ok(await until(() => ticks.filter((c) => c.type === 'body').length >= 2, 5000));
    srv.cancel(opId);
    assert.ok(await until(() => sseClosed, 5000), '访问方断开后应掐掉本机的长连接');
  } finally { agent.stop(); agent.dispose(); srv.close(); local.closeAllConnections?.(); local.close(); }
});

// ── 重连退避（10-21 回归 T5）：用假 fetch 跑完整过程，时间参数缩小 100 倍 ──
function streamFetch(plan) {
  // plan(n, signal) → 'refuse' | 'hang' | { resetAfterMs } | 'stay'
  const calls = [];
  const fetchImpl = (url, init = {}) => {
    if (!url.endsWith('/api/device/stream')) return Promise.resolve({ ok: true, status: 200 });
    const n = calls.length + 1;
    calls.push(Date.now());
    const step = plan(n);
    if (step === 'refuse') return Promise.reject(new Error('net::ERR_CONNECTION_REFUSED'));
    if (step === 'hang') {
      return new Promise((_, reject) => {
        init.signal?.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
      });
    }
    const body = {
      getReader() {
        let first = true;
        return {
          read() {
            if (first) { first = false; return Promise.resolve({ value: new TextEncoder().encode(': hb\n\n'), done: false }); }
            return new Promise((_, reject) => {
              if (step && step.resetAfterMs) setTimeout(() => reject(new Error('net::ERR_CONNECTION_RESET')), step.resetAfterMs);
              init.signal?.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
            });
          },
        };
      },
    };
    return Promise.resolve({ ok: true, status: 200, body });
  };
  return { fetchImpl, calls };
}

function bareAgent(fetchImpl, over = {}) {
  const logs = [];
  const agent = createDeviceAgent({
    log: (l) => logs.push(l),
    fetch: fetchImpl,
    getLink: () => ({ origin: 'http://127.0.0.1:1', token: 't', deviceId: 'd' }),
    getTier: () => 'control',
    setTier: () => {},
    clientInfo: () => ({ version: 'x', machineId: 'm' }),
    runDesktop: async () => ({}),
    consent: async () => 'deny',
    random: () => 0.5,          // 抖动取中值，等待 = 退避本身
    backoffMinMs: 40, backoffMaxMs: 400,
    ...over,
  });
  return { agent, logs };
}

test('退避：连上过一段时间后出错断开，从最短退避重连（以前沿用旧的 8s/16s）', async () => {
  // 1-3 次拒绝（40/80/160ms），第 4 次连上后 150ms 被重置，第 5 次连上不放
  const { fetchImpl, calls } = streamFetch((n) => (n <= 3 ? 'refuse' : n === 4 ? { resetAfterMs: 150 } : 'stay'));
  const { agent, logs } = bareAgent(fetchImpl);
  try {
    agent.start();
    assert.ok(await until(() => calls.length >= 5, 4000), '应重连到第 5 次');
    const gap = calls[4] - calls[3];
    // 第 4 次连上 150ms 后断开；复位后等 40ms 左右，而不是 320ms（旧退避 ×2）
    assert.ok(gap < 150 + 200, `断开后应很快重连，实际间隔 ${gap}ms`);
    assert.ok(logs.some((l) => /0\.[01]s 后重连：net::ERR_CONNECTION_RESET/.test(l)), logs.join('\n'));
  } finally { agent.stop(); agent.dispose(); }
});

test('首包超时：服务端接了连接却不回响应头，按超时断开重连；restart() 叫醒退避等待', async () => {
  const { fetchImpl, calls } = streamFetch((n) => (n === 1 ? 'hang' : 'refuse'));
  const { agent } = bareAgent(fetchImpl, { headerTimeoutMs: 60, backoffMinMs: 5000, backoffMaxMs: 5000 });
  try {
    agent.start();
    assert.ok(await until(() => /没有应答设备通道/.test(agent.status().error), 2000), agent.status().error);
    // 现在在 5s 的退避里睡着：restart 应当场叫醒并重连
    const n = calls.length;
    const t0 = Date.now();
    agent.restart();
    assert.ok(await until(() => calls.length > n, 1500), 'restart 后应立刻重连');
    assert.ok(Date.now() - t0 < 1500);
  } finally { agent.stop(); agent.dispose(); }
});

test('start() 幂等：已经在连时不重复广播状态', async () => {
  const { fetchImpl } = streamFetch(() => 'stay');
  let emits = 0;
  const { agent } = bareAgent(fetchImpl, { onState: () => { emits++; } });
  try {
    agent.start();
    assert.ok(await until(() => agent.status().connected, 2000));
    const before = emits;
    agent.start(); agent.start();
    assert.equal(emits, before);
  } finally { agent.stop(); agent.dispose(); }
});

test('高频小 op（端口转发、分块读写）：状态广播节流到一拍一次、最后一次必达；「正在操作」提示端口转发按端口节流，分块读写一拍最多点一次', async () => {
  const local = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); });
  await new Promise((r) => local.listen(0, '127.0.0.1', r));
  const port = local.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-dev-chunky-'));
  const file = path.join(dir, 'big.bin');
  fs.writeFileSync(file, Buffer.alloc(64, 7));
  let emits = 0;
  const activity = [];
  const agent = createDeviceAgent({
    log: () => {},
    // 回传结果的假通道：全部 200
    fetch: async () => ({ ok: true, status: 200 }),
    getLink: () => ({ origin: 'http://127.0.0.1:1', token: 't', deviceId: 'd' }),
    getTier: () => 'control',
    setTier: () => {},
    runDesktop: async () => ({}),
    consent: async () => 'deny',
    onState: () => { emits++; },
    onActivity: (_who, label) => { activity.push(label); },
    chunkyEmitMs: 300,
    forwardActivityMs: 60_000,
  });
  const link = { origin: 'http://127.0.0.1:1', token: 't' };
  const op = (n, name, args) => agent._handleOp(link, { opId: 'o-' + n, op: name, args, meta: { by: 'claude' } });
  try {
    // 浏览器 op 不点屏幕提示：反应只留在浏览器里
    await op(900, 'browser', { action: 'tabs' }).catch(() => {});
    await op(901, 'browsers', {}).catch(() => {});
    assert.equal(activity.length, 0, '浏览器 op 不应点亮屏幕提示');
    emits = 0;
    // 端口转发 10 条：只立刻广播一次 + 一次尾随；提示只点一次（转发是设备主人唯一看得到的迹象，不能整个不点）
    await Promise.all(Array.from({ length: 10 }, (_, i) => op(i, 'http.request', { port, path: '/x' + i })));
    assert.equal(emits, 1, '第一条当场广播，其余并进尾随那一次');
    assert.equal(activity.length, 1);
    assert.match(activity[0], new RegExp('访问本机端口 ' + port));
    // 换一个端口：另算，照样点一次
    await op(50, 'http.request', { port: port + 1 === 65536 ? port - 1 : port + 1, path: '/' }).catch(() => {});
    assert.equal(activity.length, 2);
    activity.length = 0;
    assert.equal(agent.status().lastOp, 'http.request');
    assert.ok(await until(() => emits === 2, 1500), '尾随广播应送达');
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(emits, 2, '尾随只有一次');

    // 分块读 8 块：提示只点一次；广播同样节流
    emits = 0;
    for (let i = 0; i < 8; i++) await op(100 + i, 'fs.read', { path: file, offset: i * 8, length: 8 });
    assert.equal(activity.length, 1);
    assert.match(activity[0], /读取文件/);
    assert.ok(emits <= 1, `分块读广播应被节流，实际 ${emits} 次`);
    assert.ok(await until(() => emits >= 1, 1500));

    // 普通 op 不受影响：每条都广播、都点亮
    await new Promise((r) => setTimeout(r, 400));
    emits = 0; activity.length = 0;
    await op(200, 'fs.stat', { path: file });
    await op(201, 'fs.stat', { path: file });
    assert.equal(emits, 2);
    assert.equal(activity.length, 2);
  } finally {
    agent.dispose();
    local.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('macOS（注入 platform）：不自报 desktop 能力，桌面类 op 直接说明不支持、不弹窗；其余能力照常', async () => {
  const srv = fakeServer();
  const origin = await srv.listen();
  const { agent, calls } = makeAgent(srv, origin, { tier: 'control', deps: { platform: 'darwin' } });
  try {
    agent.start();
    assert.ok(await until(() => srv.connected()));
    assert.ok(!srv.info.caps.includes('desktop'), 'Mac 上不该自报 desktop');
    assert.equal(srv.info.desktop, false);
    for (const cap of ['shell', 'fs.chunk']) assert.ok(srv.info.caps.includes(cap), cap);
    const r = await srv.send('desktop', { action: 'screenshot' });
    assert.equal(r.ok, false);
    assert.match(r.error, /这台 Mac 暂不支持桌面操控/);
    assert.equal(calls.desktop.length, 0, '不该调到桌面实现');
    assert.equal(calls.consent.length, 0, '不支持的事不该先弹授权窗');
  } finally { agent.stop(); srv.close(); }
});

test('Windows（注入 platform）：仍自报 desktop，桌面 op 照常转给实现', async () => {
  const srv = fakeServer();
  const origin = await srv.listen();
  const { agent, calls } = makeAgent(srv, origin, { tier: 'control', deps: { platform: 'win32' } });
  try {
    agent.start();
    assert.ok(await until(() => srv.connected()));
    assert.ok(srv.info.caps.includes('desktop'));
    assert.equal(srv.info.desktop, true);
    const r = await srv.send('desktop', { action: 'screenshot' });
    assert.equal(r.ok, true);
    assert.equal(calls.desktop.length, 1);
  } finally { agent.stop(); srv.close(); }
});

test('macOS 文案：删除说「废纸篓」，相对路径的示例是 /Users/…，不出现 Windows 的 C:\\ 与回收站', async () => {
  const srv = fakeServer();
  const origin = await srv.listen();
  const { agent, calls, setTier } = makeAgent(srv, origin, { tier: 'observe', deps: { platform: 'darwin' }, answer: () => 'deny' });
  try {
    agent.start();
    assert.ok(await until(() => srv.connected()));
    const del = await srv.send('fs.delete', { path: '/Users/alice/old.txt' });
    assert.equal(del.ok, false);
    assert.match(calls.consent[0].label, /废纸篓/);
    assert.doesNotMatch(calls.consent[0].label + del.error, /回收站/);
    setTier('control');   // 读文件在观察档也要问，换到控制档才能走到路径校验
    const rel = await srv.send('fs.read', { path: 'relative/file.txt' });
    assert.equal(rel.ok, false);
    assert.match(rel.error, /\/Users\//);
    assert.doesNotMatch(rel.error, /C:\\/);
  } finally { agent.stop(); srv.close(); }
});

test('shell（POSIX）：超时收掉整个进程组，不留下命令派生出的孤儿进程', async (t) => {
  if (process.platform === 'win32') { t.skip('进程组只在 macOS / Linux 上有'); return; }
  const srv = fakeServer();
  const origin = await srv.listen();
  const { agent } = makeAgent(srv, origin, { tier: 'control' });
  let grandchild = 0;
  try {
    agent.start();
    assert.ok(await until(() => srv.connected()));
    // 后台起一个长睡眠孙进程并打印它的 pid，shell 本身再等着：只杀 shell 的话孙进程会留下
    const r = await srv.send('shell', { command: 'sleep 60 & echo $!; wait', timeoutMs: 1000 }, undefined, { timeoutMs: 20_000 });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.result.timedOut, true);
    grandchild = Number(String(r.result.stdout).trim().split(/\s+/)[0]);
    assert.ok(grandchild > 1);
    const gone = await until(() => { try { process.kill(grandchild, 0); return false; } catch (e) { return e.code === 'ESRCH'; } }, 3000);
    assert.ok(gone, '孙进程应随进程组一起被收掉');
  } finally {
    if (grandchild > 1) { try { process.kill(grandchild, 'SIGKILL'); } catch {} }
    agent.stop(); srv.close();
  }
});

test('shell（POSIX）：孙进程逃出进程组还攥着管道时，超时后也按 timedOut 交回结果', async (t) => {
  if (process.platform === 'win32') { t.skip('进程组只在 macOS / Linux 上有'); return; }
  const srv = fakeServer();
  const origin = await srv.listen();
  const { agent } = makeAgent(srv, origin, { tier: 'control' });
  let escaped = 0;
  try {
    agent.start();
    assert.ok(await until(() => srv.connected()));
    // node 的 detached 子进程自成会话（逃出进程组），继承 stdout 管道不放
    const spawnEscaped = `"${process.execPath}" -e "const c=require('child_process').spawn('sleep',['60'],{detached:true,stdio:['ignore','inherit','inherit']});console.log(c.pid);c.unref()"`;
    const r = await srv.send('shell', { command: spawnEscaped + '; sleep 60', timeoutMs: 1000 }, undefined, { timeoutMs: 20_000 });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.result.timedOut, true);
    escaped = Number(String(r.result.stdout).trim().split(/s+/)[0]);
  } finally {
    if (escaped > 1) { try { process.kill(escaped, 'SIGKILL'); } catch {} }
    agent.stop(); srv.close();
  }
});

test('shell（POSIX）：急停（stop）收掉正在跑的命令与它派生的进程', async (t) => {
  if (process.platform === 'win32') { t.skip('进程组只在 macOS / Linux 上有'); return; }
  const srv = fakeServer();
  const origin = await srv.listen();
  const { agent } = makeAgent(srv, origin, { tier: 'control' });
  const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-estop-')), 'pid');
  let pid = 0;
  try {
    agent.start();
    assert.ok(await until(() => srv.connected()));
    srv.send('shell', { command: `sleep 60 & echo $! > '${pidFile}'; wait`, timeoutMs: 120_000 }, undefined, { timeoutMs: 20_000 }).catch(() => {});
    assert.ok(await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim()), '命令应已开始执行');
    pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.doesNotThrow(() => process.kill(pid, 0), '急停前它还活着');
    agent.stop('急停');
    const gone = await until(() => { try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; } }, 4000);
    assert.ok(gone, '急停后派生的进程应被整组收掉');
  } finally {
    if (pid > 1) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    agent.stop(); srv.close();
    try { fs.rmSync(path.dirname(pidFile), { recursive: true, force: true }); } catch {}
  }
});
