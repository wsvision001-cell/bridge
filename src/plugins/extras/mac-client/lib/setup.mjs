// 把功能登记到 ctx 上：给 Claude 的 macOS 提示、给各 agent 的路径换算工具、Mac 包的版本与下载接口、设备通道（路径配对、
// 自动挂载、成员凭据）、「Mac 路径配对」应用，外加设置页状态块。
// 依赖（会话连接的设备从哪取、核心的成员目录、加密存储）可以注入，单测不用起 bridge。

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
import { locate as realLocate, serverIdentity } from './locate.mjs';
import { usersRootInfo, listAccounts } from './core-info.mjs';
import { createCredStore, createRateLimiter, createDeliveryLog, loadSecrets } from './nas-cred.mjs';
import { createPlanner } from './planner.mjs';
import { MEMBER_NOTE, ACCOUNT_ID_RE } from './member-rule.mjs';

export const TOOL = 'translate_path';
export const DEVICE_PATH_RE = /^\/d\/([A-Za-z0-9_-]{20,})\/client\/mac\/(version|download)$/;
// 热更新的配置键：改了原地生效；别的键（hint / members / packageDir）是启用时定下的，改了整个重启
const HOT_KEYS = ['mappings', 'memberRule', 'automount'];

/** 包目录：没填 = 插件数据目录下的 packages/；填了必须是绝对路径。 */
export function packageDirOf(ctx, config) {
  const v = String(config.packageDir || '').trim();
  if (!v) return { dir: path.join(ctx.dataDir, 'packages'), custom: false };
  if (!path.isAbsolute(v)) return { dir: '', custom: true, problem: `包目录「${v.slice(0, 80)}」不是绝对路径` };
  return { dir: path.resolve(v), custom: true };
}

/** 成员总规则、自动挂载开关的缺省值（老配置里没有这几个键：行为和以前完全一样）。 */
export function memberConfigOf(config) {
  const m = config?.memberRule && typeof config.memberRule === 'object' && !Array.isArray(config.memberRule) ? config.memberRule : {};
  return { memberRule: { enabled: m.enabled === true, mac: String(m.mac || ''), wide: m.wide === true }, automount: config?.automount !== false };
}

export function setup(ctx, config, deps = {}) {
  const linkOf = deps.sessionLink || sessionDeviceLink;
  const isHost = deps.isHost || isServerHost;
  // 规则里写的设备名算不算数：成员的会话只认设备 id（见 paths.ruleFitsDevice）。
  // 「成员的会话也给」关着时，换算工具只给服务器主机本人的会话；成员总规则开着时成员也有，但名字照样不算数。
  const byNameFor = async (identity) => (identity?.kind === 'user' && !config.members ? false : (!config.members || !!(await isHost(identity))));
  // 对照表、成员总规则、自动挂载开关可以热更新（配对应用保存时走 ctx.setConfig，不能让整个插件跟着重启）：用可换的变量
  let mappingsRaw = Array.isArray(config.mappings) ? config.mappings : [];
  let { rules, problems } = normalizeRules(mappingsRaw);
  let live = memberConfigOf(config);
  const base = `/api/plugin/${ctx.id}`;
  const pkg = packageDirOf(ctx, config);
  if (pkg.dir && !pkg.custom) { try { mkdirSync(pkg.dir, { recursive: true }); } catch {} }
  for (const p of problems) ctx.warn('路径对照表：' + p);
  if (pkg.problem) ctx.warn(pkg.problem);

  // ── 0. 设备通道、NAS 凭据、挂载计划器 ──
  // 核心的加密存储是动态 import 的：没加载完或拿不到时凭据不能保存（绝不退回明文）
  let secretsMod = deps.secrets !== undefined ? deps.secrets : null;
  if (deps.secrets === undefined) loadSecrets().then((m) => { secretsMod = m; ctx.status.refresh?.(); }, () => {});
  const store = ctx.store || { get: (k, d) => d, set: () => {}, delete: () => {} };
  const kv = { get: (k, d) => store.get(k, d), set: (k, v) => store.set(k, v), delete: (k) => (store.delete ? store.delete(k) : store.set(k, null)) };
  const creds = createCredStore({ dir: path.join(ctx.dataDir, 'nas-cred'), secrets: () => secretsMod, meta: kv });
  const limiter = createRateLimiter();
  const deliveries = createDeliveryLog({ store: kv });
  const localOrigin = makeLocalOrigin(ctx);
  const deviceAuth = deps.deviceAuth || makeDeviceAuth({ localOrigin, onUnreachable: localOrigin.reset });
  let planner = null;
  const channel = createMacChannel({
    ctx, deviceAuth, store: ctx.store || null,
    mounts: {
      planOf: (device) => planner.planOf(device),
      credentials: {
        check: (device) => planner.credentialCheck(device),
        limit: (deviceId, accountId) => limiter.take(deviceId, accountId),
        seal: ({ clientPub, rev }) => creds.seal({ clientPub, rev }),
        delivered: ({ device, accountId, rev }) => {
          deliveries.add({ deviceId: device.id, accountId, rev, at: Date.now() });
          ctx.log(`已向成员 ${accountId} 的设备 ${String(device.name || device.id).slice(0, 40)} 下发 NAS 凭据`);   // 日志里不带任何秘密
          ctx.status.refresh?.();
        },
      },
    },
  });
  ctx.onDispose?.(() => channel.dispose());
  planner = createPlanner({
    getRules: () => rules,
    getConfig: () => ({ ...live, members: config.members === true }),
    core: deps.core || { usersRootInfo, listAccounts },
    locate: deps.locate || realLocate,
    serverIdentity: deps.serverIdentity || serverIdentity,
    ownDevices: (who) => ownDevices(ctx.ops, who),
    channel, creds, deliveries,
    warn: (m) => ctx.warn(m),
    intervalMs: deps.plannerIntervalMs,
  });
  ctx.onDispose?.(() => planner.dispose());

  // ── 会话看到什么 ──
  // 主机的会话（admin、非沙箱）：全部规则，设备名也算，没有围栏。
  // 成员的会话：成员总规则里他自己的那 1–2 条；「成员的会话也给」开着时再加管理员写给「所有 Mac」和按设备 id 写给他自己 Mac 的规则；
  // 一切换算都过成员围栏（_system、别人的目录、他自己的 .bridge 换算不出；读不到 usersRoot 时全部拒绝）。
  const eligible = (c) => (c?.kind === 'admin' ? !c.sandbox && rules.length > 0 : c?.kind === 'user' && (planner.memberOn() || (config.members && rules.length > 0)));
  async function viewFor(c, macs) {
    if (c?.kind !== 'user') return { adminRules: rulesFor(rules, macs, { byName: true }), own: [], fence: null, member: null };
    await planner.ready;
    const id = String(c.user || '');
    const adminRules = config.members ? rulesFor(rules, macs, { byName: await byNameFor(c) }) : [];
    return { adminRules, own: planner.memberRulesOf(id), fence: planner.fenceOf(id), member: planner.memberLine(id) };
  }

  // ── 1. macOS 提示（只给 Claude：ctx.claude.prompt 只能同步算，要查设备得走能 await 的每轮参数）──
  if (config.hint) {
    ctx.claude.options(async (turn) => {
      const c = turn.ctx;
      if (!eligible(c)) return undefined;
      const devices = await ownDevices(ctx.ops, c);
      if (!devices.some(isMacDevice)) return undefined;
      const link = await linkOf(c, turn.sessionId);
      const targets = targetsOf(devices, link);
      const v = await viewFor(c, targets);
      const text = macHint(targets, c.kind === 'user' && !config.members ? [] : rules, {
        tool: `mcp__${ctx.id}__${TOOL}`, byName: await byNameFor(c),
        ...(c.kind === 'user' ? { member: v.member, fence: v.fence } : {}),
      });
      return text ? { append: text } : undefined;
    }, { who: 'members' });
  }

  // ── 2. 换算工具（各 agent 都给；表是空的就不给）──
  ctx.tools.add({
    name: TOOL,
    description: '服务端路径与 Mac 设备上挂载路径（/Volumes/…）互相换算，按管理员配的对照表。不给 path 时列出能用的对照规则。'
      + '换不出来就说明这个位置没共享给 Mac，别自己拼路径。',
    access: 'read',
    who: 'members',
    when: (turn) => eligible(turn?.ctx),
    params: {
      path: { type: 'string', desc: '要换算的绝对路径：服务端的 D:\\…、\\\\主机\\共享\\…，或 Mac 上的 /Volumes/…' },
      to: { type: 'string', enum: ['auto', 'mac', 'server'], default: 'auto', desc: 'mac = 换成 Mac 路径；server = 换回服务端路径；auto 按路径样子判断' },
      device: { type: 'string', desc: '你自己的某台 Mac 的设备名或 id；不给时按你自己的所有 Mac 设备筛规则' },
    },
    handler: async (args, turn) => {
      const c = turn?.ctx;
      // 只在自己的 Mac 里找：指名一台 Windows 设备换出来的 Mac 路径没有意义
      const macs = (await ownDevices(ctx.ops, c)).filter(isMacDevice);
      const want = args.device ? findDevice(macs, args.device) : null;
      if (args.device && !want) return { ok: false, message: `找不到 Mac 设备「${String(args.device).slice(0, 40)}」` };
      if (c?.kind !== 'user') {
        const usable = rulesFor(rules, want ? [want] : macs, { byName: await byNameFor(c) });
        if (!args.path) return { rules: usable.map((r) => ({ rule: describeRule(r), device: r.device || '所有 Mac', ...(r.note ? { note: r.note } : {}) })) };
        return translatePath(args.path, usable, { to: args.to || 'auto' });
      }
      const v = await viewFor(c, want ? [want] : macs);
      const usable = [...v.own, ...v.adminRules];
      if (!args.path) {
        return { rules: usable.filter((r) => !v.fence.denies(r.server)).map((r) => ({ rule: describeRule(r), device: r.device || '所有 Mac', ...(r.note ? { note: r.note } : {}) })) };
      }
      return withMounted(translatePath(args.path, usable, { to: args.to || 'auto', fence: v.fence }), String(c.user || ''));
    },
  });

  // 成员会话里换算出了他自己的目录：附上他的 Mac 现在有没有挂上
  function withMounted(r, id) {
    if (!r?.ok || r.rule?.note !== MEMBER_NOTE) return r;
    const m = planner.macMountedOf(id);
    if (m === null || m === undefined) return { ...r, macMounted: null };
    return m ? { ...r, macMounted: true } : { ...r, macMounted: false, message: '你的 Mac 现在没挂上这个文件夹，先在 Mac 上打开 Bridge 等它自动挂上，或看管理员页面的原因' };
  }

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
  // 路径配对、自动挂载、成员凭据用的接口（tasks / report / probe / mounts / credential）共用同一个中间件，鉴权和限频在 mac-channel 里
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
  // translate 另有 as=<账号 id>：预览这个成员的会话会拿到的规则和换算结果
  ctx.route('GET', `${base}/translate`, async (req, res, url) => {
    const me = ctx.http.host(req, res);
    if (!me) return;
    const p = url.searchParams.get('path') || '';
    const to = ['mac', 'server'].includes(url.searchParams.get('to')) ? url.searchParams.get('to') : 'auto';
    const dev = url.searchParams.get('device') || '';
    const as = url.searchParams.get('as') || '';
    if (as) {
      if (!ACCOUNT_ID_RE.test(as)) return ctx.http.json(res, 400, { error: '账号 id 不对' });
      const who = { kind: 'user', user: as };
      const macs = (await ownDevices(ctx.ops, who)).filter(isMacDevice);
      const want = dev ? findDevice(macs, dev) || { id: dev, name: dev } : null;
      const v = await viewFor(who, want ? [want] : macs);
      const usable = [...v.own, ...v.adminRules];
      if (!p) return ctx.http.json(res, 200, { as, rules: usable.filter((r) => !v.fence.denies(r.server)).map((r) => ({ rule: describeRule(r), device: r.device, note: r.note })), problems });
      return ctx.http.json(res, 200, { as, ...withMounted(translatePath(p, usable, { to, fence: v.fence }), as) });
    }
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

  // ── 4b. 配置热更新：对照表、成员总规则、自动挂载开关变了就原地换（配对应用保存走这条），别的配置变了照旧整个重启 ──
  // 提示、换算工具的登记（hint / members 决定登不登、给谁）和包目录都是启用时定下的，改了只能重启。
  ctx.onConfig?.((next, prev) => {
    for (const k of Object.keys({ ...next, ...prev })) {
      if (HOT_KEYS.includes(k)) continue;
      if (JSON.stringify(next[k]) !== JSON.stringify(prev[k])) return false;
    }
    mappingsRaw = Array.isArray(next.mappings) ? next.mappings : [];
    ({ rules, problems } = normalizeRules(mappingsRaw));
    live = memberConfigOf(next);
    for (const p of problems) ctx.warn('路径对照表：' + p);
    recheckSaved();
    planner.schedule({ force: true });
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
    planner.schedule();
    ctx.status.refresh?.();
  });
  channel.onAutomount?.(() => ctx.status.refresh?.());
  registerPairApp(ctx, {
    channel, getMappings: () => mappingsRaw, isHost,
    members: {
      planner, creds,
      getRule: () => live.memberRule,
      deliveredDevices: () => new Set(deliveries.list().map((x) => x.deviceId)).size,
      onCredChanged: () => { planner.schedule(); ctx.status.refresh?.(); },
    },
  });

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
    const snap = planner.snapshot();
    const cred = creds.info();
    let tone = issues.length ? 'warn' : 'ok';
    const memberItems = [];
    if (snap.enabled) {
      memberItems.push({ label: '成员工作空间', value: snap.coreOk ? `已启用，${snap.counts.ok} 人已挂上，${snap.counts.bad} 人有问题` : '已启用，但读不到成员目录的位置，成员会话的路径换算已关闭', ...(snap.coreOk ? (snap.counts.bad || snap.wide || snap.exposed ? { tone: 'warn' } : {}) : { tone: 'error' }) });
      memberItems.push({ label: 'NAS 凭据', value: !cred.available ? '这台 bridge 不支持加密保存' : cred.set ? '已设置（不显示内容）' : '还没有设置', ...(cred.set ? {} : { tone: 'warn' }) });
      if (!snap.coreOk) { issues.push('读不到成员目录的位置，成员会话的路径换算已关闭'); tone = 'error'; }
      else if (snap.wide) { issues.push('「允许成员的 Mac 挂上整个共享」开着，请确认 NAS 上成员账号读不到 _system 和别人的目录'); tone = tone === 'error' ? tone : 'warn'; }
      if (snap.exposed) { issues.push(`${snap.exposed} 位「普通」档成员在 Mac 上看得到自己目录里的 .bridge`); tone = tone === 'error' ? tone : 'warn'; }
    }
    const items = [
      { label: '路径对照', value: `${rules.length} 条可用${problems.length ? `，${problems.length} 条有问题` : ''}` },
      { label: '自动配对', value: `${autoCount} 条` },
      { label: 'Mac 上报', value: newest ? `${newest.deviceName || newest.deviceId}：${Math.max(0, Math.round((Date.now() - newest.receivedAt) / 60_000))} 分钟前` : '还没有收到' },
      ...(macIssues.size ? [{ label: '自动配对的行和最新上报对不上', value: [...macIssues.values()].flat().slice(0, 2).join('；'), tone: 'warn' }] : []),
      ...memberItems,
      { label: 'Mac 包目录', value: pkg.dir || '（未设好）' },
      { label: '最新 Mac 包', value: rel ? `${rel.version}（${rel.files.map((f) => f.name).join('、')}）` : '无' },
    ];
    return {
      tone,
      text: issues.length ? issues.slice(0, 3).join('；') : `对照表 ${rules.length} 条；${rel ? 'Mac 包 ' + rel.version : '还没放 Mac 包'}`,
      items,
    };
  });

  ctx.log(`已启用：对照表 ${rules.length} 条，Mac 包目录 ${pkg.dir || '（未设好）'}${live.memberRule.enabled ? '，成员工作空间已启用' : ''}`);
}
