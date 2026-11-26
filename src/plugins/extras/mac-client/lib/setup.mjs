// 把三项功能登记到 ctx 上：给 Claude 的 macOS 提示、给各 agent 的路径换算工具、Mac 包的版本与下载接口，外加设置页状态块。
// 依赖（会话连接的设备从哪取）可以注入，单测不用起 bridge。

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { normalizeRules, translatePath, describeRule, formatPath } from './paths.mjs';
import { ownDevices, findDevice, rulesFor, targetsOf, isMacDevice } from './devices.mjs';
import { macHint } from './hint.mjs';
import { scanPackages, latestRelease, findPackage, sendPackage, sha256Of } from './packages.mjs';
import { isNewer, validVersion } from './versions.mjs';
import { sessionDeviceLink } from './session-link.mjs';
import { makeDeviceAuth, makeLocalOrigin, noAuthRequestOk } from './device-auth.mjs';
import { isServerHost } from './host-check.mjs';
import { createMacChannel, CHANNEL_RE } from './mac-channel.mjs';
import { registerPairApp } from './pair-app.mjs';
import { macSideIssues, isAutoNote } from './pairing.mjs';
import { testPairing } from './probe.mjs';

export const TOOL = 'translate_path';
export const DEVICE_PATH_RE = /^\/d\/([A-Za-z0-9_-]{20,})\/client\/mac\/(version|download)$/;

/** 包目录：没填 = 插件数据目录下的 packages/；填了必须是绝对路径。 */
export function packageDirOf(ctx, config) {
  const v = String(config.packageDir || '').trim();
  if (!v) return { dir: path.join(ctx.dataDir, 'packages'), custom: false };
  if (!path.isAbsolute(v)) return { dir: '', custom: true, problem: `包目录「${v.slice(0, 80)}」不是绝对路径` };
  return { dir: path.resolve(v), custom: true };
}

export function setup(ctx, config, deps = {}) {
  const linkOf = deps.sessionLink || sessionDeviceLink;
  const isHost = deps.isHost || isServerHost;
  // 规则里写的设备名算不算数：成员的会话只认设备 id（见 paths.ruleFitsDevice）。
  // 「成员的会话也给」关着时，核心只把提示和工具交给服务器主机本人的会话，不用再问。
  const byNameFor = async (identity) => !config.members || !!(await isHost(identity));
  // 对照表可以热更新（配对应用保存时走 ctx.setConfig，不能让整个插件跟着重启）：rules / problems 是可换的变量
  let mappingsRaw = Array.isArray(config.mappings) ? config.mappings : [];
  let { rules, problems } = normalizeRules(mappingsRaw);
  const who = config.members ? 'members' : 'host';
  const base = `/api/plugin/${ctx.id}`;
  const pkg = packageDirOf(ctx, config);
  if (pkg.dir && !pkg.custom) { try { mkdirSync(pkg.dir, { recursive: true }); } catch {} }
  for (const p of problems) ctx.warn('路径对照表：' + p);
  if (pkg.problem) ctx.warn(pkg.problem);

  // ── 1. macOS 提示（只给 Claude：ctx.claude.prompt 只能同步算，要查设备得走能 await 的每轮参数）──
  if (config.hint) {
    ctx.claude.options(async (turn) => {
      const devices = await ownDevices(ctx.ops, turn.ctx);
      if (!devices.some(isMacDevice)) return undefined;
      const link = await linkOf(turn.ctx, turn.sessionId);
      const text = macHint(targetsOf(devices, link), rules, { tool: `mcp__${ctx.id}__${TOOL}`, byName: await byNameFor(turn.ctx) });
      return text ? { append: text } : undefined;
    }, { who });
  }

  // ── 2. 换算工具（各 agent 都给；表是空的就不给）──
  ctx.tools.add({
    name: TOOL,
    description: '服务端路径与 Mac 设备上挂载路径（/Volumes/…）互相换算，按管理员配的对照表。不给 path 时列出能用的对照规则。'
      + '换不出来就说明这个位置没共享给 Mac，别自己拼路径。',
    access: 'read',
    who,
    when: () => rules.length > 0,
    params: {
      path: { type: 'string', desc: '要换算的绝对路径：服务端的 D:\\…、\\\\主机\\共享\\…，或 Mac 上的 /Volumes/…' },
      to: { type: 'string', enum: ['auto', 'mac', 'server'], default: 'auto', desc: 'mac = 换成 Mac 路径；server = 换回服务端路径；auto 按路径样子判断' },
      device: { type: 'string', desc: '你自己的某台 Mac 的设备名或 id；不给时按你自己的所有 Mac 设备筛规则' },
    },
    handler: async (args, turn) => {
      // 只在自己的 Mac 里找：指名一台 Windows 设备换出来的 Mac 路径没有意义
      const macs = (await ownDevices(ctx.ops, turn?.ctx)).filter(isMacDevice);
      const want = args.device ? findDevice(macs, args.device) : null;
      if (args.device && !want) return { ok: false, message: `找不到 Mac 设备「${String(args.device).slice(0, 40)}」` };
      const usable = rulesFor(rules, want ? [want] : macs, { byName: await byNameFor(turn?.ctx) });
      if (!args.path) return { rules: usable.map((r) => ({ rule: describeRule(r), device: r.device || '所有 Mac', ...(r.note ? { note: r.note } : {}) })) };
      return translatePath(args.path, usable, { to: args.to || 'auto' });
    },
  });

  // ── 3. Mac 包：版本信息与下载（要登录：主机或成员都行）──
  const listing = async () => (pkg.dir ? scanPackages(pkg.dir) : { packages: [], problems: [pkg.problem] });

  ctx.route('GET', `${base}/release`, async (req, res, url) => {
    const me = ctx.http.user(req, res);
    if (!me) return;
    const current = String(url.searchParams.get('current') || '').trim().slice(0, 40);
    const { packages } = await listing();
    const rel = latestRelease(packages);
    const cur = validVersion(current) ? current : '';
    if (!rel) return ctx.http.json(res, 200, { available: false, version: null, files: [], ...(cur ? { current: cur, newer: false } : {}) });
    const files = [];
    for (const f of rel.files) {
      let sha256 = null;
      try { sha256 = await sha256Of(f); } catch {}
      files.push({ name: f.name, kind: f.kind, size: f.size, sha256, updatedAt: new Date(f.mtimeMs).toISOString(), url: `${base}/download?name=${encodeURIComponent(f.name)}` });
    }
    ctx.http.json(res, 200, {
      available: true, version: rel.version, notes: rel.notes, files, url: files[0].url,
      ...(cur ? { current: cur, newer: isNewer(rel.version, cur) } : {}),
    });
  });

  // HEAD 给下载器先问大小、断点续传用
  ctx.route(['GET', 'HEAD'], `${base}/download`, async (req, res, url) => {
    const me = ctx.http.user(req, res);
    if (!me) return;
    const { packages } = await listing();
    const hit = findPackage(packages, url.searchParams.get('name'));
    if (!hit) return ctx.http.json(res, 404, { error: '没有这个包' });
    await sendPackage(req, res, pkg.dir, hit);
  });

  // ── 3b. 同一份包，走 Mac 客户端的设备通道：/d/<设备令牌>/client/mac/version、/client/mac/download ──
  // 核心在 /d/<令牌>/ 下挂的是一个中间件（routes/devices.mjs），认不出的子路径一律回 410。插件的中间件排在它前面
  //（order 小的先跑；公网预览接管在 -200，排在它后面），只接这两条路径，别的原样放行给核心。
  const localOrigin = makeLocalOrigin(ctx);
  const deviceAuth = deps.deviceAuth || makeDeviceAuth({ localOrigin, onUnreachable: localOrigin.reset });
  // 路径配对用的三条接口（tasks / report / probe）共用同一个中间件，鉴权和限频在 mac-channel 里
  const channel = createMacChannel({ ctx, deviceAuth, store: ctx.store || null });
  ctx.onDispose?.(() => channel.dispose());
  ctx.router.use(async (req, res, url) => {
    const ch = CHANNEL_RE.exec(url.pathname);
    if (ch) return channel.handle(req, res, url, ch);
    const m = DEVICE_PATH_RE.exec(url.pathname);
    if (!m || (req.method !== 'GET' && req.method !== 'HEAD')) return undefined;
    // 免鉴权的本机实例：核心的回环守卫排在这个中间件后面，这里先按同一标准查（见 device-auth.noAuthRequestOk）
    if (ctx.runtime?.noAuth && !noAuthRequestOk(req)) { ctx.http.text(res, 403, 'forbidden'); return false; }
    const auth = await deviceAuth(m[1]);
    if (!auth.ok) { ctx.http.json(res, auth.status, auth.body); return false; }
    const { packages } = await listing();
    const rel = latestRelease(packages);
    if (m[2] === 'version') {
      if (!rel) { ctx.http.json(res, 404, { error: '这台 bridge 还没有 Mac 客户端包' }); return false; }
      const f = rel.files[0];
      let sha256;
      try { sha256 = await sha256Of(f); } catch { ctx.http.json(res, 503, { error: '包正在更换，请稍后再试' }); return false; }
      const current = String(url.searchParams.get('current') || '').trim().slice(0, 40);
      const cur = validVersion(current) ? current : '';
      ctx.http.json(res, 200, {
        version: rel.version, fileName: f.name, size: f.size, sha256, notes: rel.notes,
        downloadPath: '/client/mac/download', updatedAt: new Date(f.mtimeMs).toISOString(),
        ...(cur ? { current: cur, newer: isNewer(rel.version, cur) } : {}),
      });
      return false;
    }
    // 下载：不带 name 就发版本信息里那一个（最新一版的首选文件）；带 name 只认列出来的包
    const name = url.searchParams.get('name');
    const hit = name ? findPackage(packages, name) : rel?.files[0];
    if (!hit) { ctx.http.json(res, 404, { error: name ? '没有这个包' : '这台 bridge 还没有 Mac 客户端包' }); return false; }
    await sendPackage(req, res, pkg.dir, hit);
    return false;
  }, { order: -10 });

  // ── 4. 给管理员自查：换算一个路径、看看自己的会话会拿到什么提示（只有服务器主机）──
  ctx.route('GET', `${base}/translate`, async (req, res, url) => {
    const me = ctx.http.host(req, res);
    if (!me) return;
    const p = url.searchParams.get('path') || '';
    const to = ['mac', 'server'].includes(url.searchParams.get('to')) ? url.searchParams.get('to') : 'auto';
    const dev = url.searchParams.get('device') || '';
    const devices = await ownDevices(ctx.ops, me);
    const want = dev ? findDevice(devices, dev) || { id: dev, name: dev } : null;
    const usable = want ? rulesFor(rules, [want], { byName: true }) : rules;
    ctx.http.json(res, 200, p ? translatePath(p, usable, { to }) : { rules: usable.map((r) => ({ rule: describeRule(r), device: r.device, note: r.note })), problems });
  });
  ctx.route('GET', `${base}/hint`, async (req, res, url) => {
    const me = ctx.http.host(req, res);
    if (!me) return;
    const devices = await ownDevices(ctx.ops, me);
    const sid = url.searchParams.get('session') || '';
    const link = sid ? await linkOf(me, sid) : undefined;
    ctx.http.json(res, 200, { enabled: !!config.hint, link: link || null, text: config.hint ? macHint(targetsOf(devices, link), rules, { tool: `mcp__${ctx.id}__${TOOL}`, byName: true }) : '' });
  });

  // ── 4b. 配置热更新：只有对照表变了就原地换规则（配对应用保存走这条），别的配置变了照旧整个重启 ──
  // 提示、换算工具的登记（hint / members 决定登不登、给谁）和包目录都是启用时定下的，改了只能重启。
  ctx.onConfig?.((next, prev) => {
    for (const k of ['hint', 'members', 'packageDir']) if (JSON.stringify(next[k]) !== JSON.stringify(prev[k])) return false;
    mappingsRaw = Array.isArray(next.mappings) ? next.mappings : [];
    ({ rules, problems } = normalizeRules(mappingsRaw));
    for (const p of problems) ctx.warn('路径对照表：' + p);
    recheckSaved();
    ctx.status.refresh?.();
    return true;
  });

  // ── 4c. 路径配对：Mac 上报的接收、「Mac 路径配对」应用（只给主机）、保存后的自查 ──
  const macIssues = new Map();     // 设备 id → [问题]
  const notified = new Set();      // 已经提醒过的问题（同一条只发一次）
  function recheckSaved() {
    macIssues.clear();
    for (const e of channel.listReports()) {
      const list = macSideIssues(rules, e.deviceId, e.report);
      if (list.length) macIssues.set(e.deviceId, list);
    }
  }
  recheckSaved();
  channel.onReport((deviceId, entry) => {
    const list = macSideIssues(rules, deviceId, entry.report);
    if (list.length) macIssues.set(deviceId, list); else macIssues.delete(deviceId);
    for (const text of list) {
      if (notified.has(text)) continue;
      notified.add(text);
      try { ctx.notify?.({ title: '路径对照和 Mac 上报对不上', body: text, level: 'warn' }); } catch {}
    }
    ctx.status.refresh?.();
  });
  registerPairApp(ctx, { channel, getMappings: () => mappingsRaw, isHost });

  // 设置页按钮：把自动配对的行全部重测一遍，只报结果，不改表（按钮不带参数）
  ctx.action?.({
    id: 'retest', label: '重测自动配对', desc: '对每条自动配对的对照行，在两边各写读一个测试文件，看是不是还通。不会改对照表。',
    handler: async (who) => {
      if (!(await isHost(who))) throw new Error('只有服务器主机能重测');
      const auto = rules.filter((r) => isAutoNote(r.note) && r.device);
      if (!auto.length) return '没有自动配对的行';
      const devices = await ownDevices(ctx.ops, who);
      const t0 = Date.now();
      const lines = [];
      let skipped = 0;
      for (const r of auto) {
        if (Date.now() - t0 > 30_000) { skipped++; continue; }
        const d = devices.find((x) => x.id === r.device);
        const name = describeRule(r);
        if (!d || !d.online) { lines.push(`${name}：设备不在线`); continue; }
        const t = await testPairing({ serverDir: formatPath(r.server), macDir: formatPath(r.mac), deviceId: d.id, channel });
        lines.push(`${name}：${t.ok ? '通' : t.message}`);
      }
      return lines.join('；').slice(0, 480) + (skipped ? `；另有 ${skipped} 条时间不够没测` : '');
    },
  });

  // ── 5. 设置页状态块 ──
  ctx.status(async () => {
    const { packages, problems: pkgProblems } = await listing();
    const rel = latestRelease(packages);
    const issues = [...problems, ...pkgProblems.filter(Boolean), ...[...macIssues.values()].flat()];
    const reports = channel.listReports();
    const autoCount = rules.filter((r) => isAutoNote(r.note)).length;
    const newest = reports.reduce((a, e) => (!a || e.receivedAt > a.receivedAt ? e : a), null);
    const items = [
      { label: '路径对照', value: `${rules.length} 条可用${problems.length ? `，${problems.length} 条有问题` : ''}` },
      { label: '自动配对', value: `${autoCount} 条` },
      { label: 'Mac 上报', value: newest ? `${newest.deviceName || newest.deviceId}：${Math.max(0, Math.round((Date.now() - newest.receivedAt) / 60_000))} 分钟前` : '还没有收到' },
      ...(macIssues.size ? [{ label: '自动配对的行和最新上报对不上', value: [...macIssues.values()].flat().slice(0, 2).join('；'), tone: 'warn' }] : []),
      { label: 'Mac 包目录', value: pkg.dir || '（未设好）' },
      { label: '最新 Mac 包', value: rel ? `${rel.version}（${rel.files.map((f) => f.name).join('、')}）` : '无' },
    ];
    return {
      tone: issues.length ? 'warn' : 'ok',
      text: issues.length ? issues.slice(0, 3).join('；') : `对照表 ${rules.length} 条；${rel ? 'Mac 包 ' + rel.version : '还没放 Mac 包'}`,
      items,
    };
  });

  ctx.log(`已启用：对照表 ${rules.length} 条，Mac 包目录 ${pkg.dir || '（未设好）'}`);
}
