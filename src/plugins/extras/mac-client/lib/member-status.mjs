// 成员状态表：每位成员的 Mac 是否在线、是否已挂上他自己的文件夹、没挂上的原因。
// 纯函数：把服务端那一侧的计划结果、设备列表、Mac 的最近一次上报合成表格行。码稳定，别改名；中文是给管理员看的。

const WIDE_HINT = '改成以 {账号} 结尾的模板（一人一个共享更稳妥）；确实要挂整个共享时再打开「允许挂上整个共享」，挂上的范围会比他自己的目录大';

const retryText = (p) => (p.nextRetryAt ? `（下次重试：${p.nextRetryAt}）` : '');
const blockedText = (p) => (p.blockedUntil ? `（暂停重试到 ${p.blockedUntil}）` : '');

/** 原因码 → { message, hint }。p 是上下文（problem、mountPoints、nextRetryAt、tier）。 */
export const MEMBER_MESSAGES = {
  // 服务端这一侧：连计划都算不出来
  'rule-off': () => ({ message: '成员工作空间没有启用', hint: '' }),
  'users-root-unknown': () => ({ message: '读不到成员目录的位置，成员会话的路径换算已关闭', hint: '插件和服务端版本对不上，请升级插件' }),
  'template-invalid': (p) => ({ message: '路径模板不合法' + (p.problem ? '：' + p.problem : ''), hint: '改成如 /Volumes/{账号}' }),
  'account-disabled': () => ({ message: '账号已停用', hint: '' }),
  'trust-pending': () => ({ message: '完全信任待管理员确认', hint: '这是分档之前建的账号：在控制台「用户」页确认保留完全信任（或降为普通）之前，他的 Mac 不挂 NAS、也不下发凭据；确认后自动放行' }),
  'tier-user': () => ({ message: '普通档：不需要挂载', hint: '普通档成员由 bridge 沙箱隔离，Mac 不挂 NAS、不下发凭据；要挂载请把他改成完全信任档' }),
  'nas-down': () => ({ message: '服务端连不上 NAS，他的会话发消息会被拦下', hint: '请检查 NAS 和网络；不会自动改工作空间路径，恢复后自动放行' }),
  'server-dir-missing': () => ({ message: '服务端上还没有他的目录', hint: '成员第一次登录时服务端会建目录' }),
  'not-network': () => ({ message: '他的目录在服务端本机盘上，没有共享出去，Mac 挂不了', hint: '把 usersRoot 放到 NAS 上，或在 Windows 上共享它（「迁移到…」以后提供）' }),
  'server-unreachable': () => ({ message: '服务端连不上他的目录所在的网络位置', hint: '对方可能没开共享、已睡眠或掉线，请在服务端手动打开一次试试' }),
  'target-missing': () => ({ message: 'NAS 能连上，但服务端上没有他的文件夹（可能被改名或删了）', hint: '请检查 NAS 上他的目录是否存在，或修正对应的目录符号链接 / 路径' }),
  'target-denied': () => ({ message: 'NAS 能连上，但服务端没有权限读他的文件夹', hint: '请检查 NAS 上的权限设置，或服务端访问 NAS 使用的账号' }),
  'template-mismatch': () => ({ message: '路径模板和网络位置对不上（挂出来的名字不是 Mac 路径里的那一段）', hint: '改模板，或者改 NAS 上的目录结构' }),
  'mountpoint-not-allowed': () => ({ message: '模板要求挂在不允许的位置', hint: '挂载点要在 /Volumes 下面，或在成员的用户目录下面' }),
  'wide-blocked': () => ({ message: '模板会让成员的 Mac 挂上整个共享（包含别人的目录）', hint: WIDE_HINT }),
  'no-credential': () => ({ message: '还没有配 NAS 凭据', hint: '在上面的表单里填成员统一的 NAS 账号和密码' }),
  locating: () => ({ message: '正在查询他的目录在网络上的位置', hint: '稍等几秒再刷新' }),
  // 设备这一侧
  'no-mac': () => ({ message: '他没有登记 Mac 设备', hint: '在他的 Mac 上装 Bridge 客户端，用他的账号登录' }),
  'mac-offline': (p) => ({ message: 'Mac 不在线' + (p.lastSeenText ? `（最后一次联系：${p.lastSeenText}）` : ''), hint: '打开那台 Mac 上的 Bridge' }),
  'client-old': () => ({ message: 'Mac 在线，但客户端不会自动挂载', hint: '升级 Mac 上的 Bridge 客户端' }),
  pending: (p) => ({ message: '正在挂载或等待重试' + (p.nextRetryAt ? `（下次重试：${p.nextRetryAt}）` : ''), hint: 'NAS 没开或者网络不通时，客户端会自己重试' }),
  // 客户端报来的结果码
  'auth-failed': (p = {}) => ({ message: 'NAS 拒绝了统一账号的用户名或密码' + blockedText(p), hint: '检查插件里配的凭据；客户端不会反复重试，免得把 NAS 账号锁了' }),
  'auth-needed': (p = {}) => ({ message: '需要先在访达里连一次并记住密码' + blockedText(p), hint: '在访达里连一次 smb://…，勾选「在钥匙串中记住此密码」' }),
  'host-unreachable': (p) => ({ message: 'Mac 连不上 NAS' + retryText(p), hint: '检查 NAS 是否开机、Mac 的网络' }),
  'path-missing': () => ({ message: 'NAS 上没有这个共享或子目录', hint: '检查共享名、子目录是否存在' }),
  suffixed: (p) => ({ message: `Mac 把它挂成了 ${(p.mountPoints || [])[0] || '/Volumes/…-1'}，说明已经有一个同名的卷`, hint: '请在访达里推出多余的那个，客户端会自动重挂' }),
  duplicate: (p) => ({ message: `同一个共享被挂了多处：${(p.mountPoints || []).join('、')}`, hint: '请在访达里推出多余的，只留一个' }),
  elsewhere: (p) => ({ message: `已经挂在别的位置：${(p.mountPoints || [])[0] || ''}`, hint: '请推出后让客户端重挂，或让路径模板和实际挂载点一致' }),
  'mountpoint-taken': () => ({ message: '挂载点被别的卷或本地目录占着', hint: '请在 Mac 上移走它，或推出那个卷' }),
  'keychain-locked': (p) => ({ message: 'Mac 的钥匙串是锁着的' + retryText(p), hint: '解锁 Mac（解锁后客户端会自动再试）' }),
  'keychain-error': () => ({ message: '写入或读取 Mac 钥匙串出错', hint: '看 Mac 客户端的日志' }),
  unsupported: () => ({ message: '这台 Mac 的系统或客户端不支持这种挂载方式', hint: '升级客户端，或者改用「一人一个共享」配合 /Volumes/{账号}' }),
  ejected: () => ({ message: '他把卷推出了，客户端不会马上重挂', hint: '下次唤醒、网络变化或重新登录后会再挂' }),
  'mount-failed': (p) => ({ message: 'Mac 挂载失败' + retryText(p), hint: '看 Mac 客户端的日志' }),
  // 叠加在「已挂上」上的警告
  'bridge-dir-visible': () => ({ message: '已挂上，他在 Mac 上看得到自己目录里的 .bridge', hint: '完全信任档的命令行与服务进程同一系统账户，.bridge 本来就没有隔离，不用处理；想多一层保险，可选在 NAS 上对成员账号拒绝 .bridge' }),
  'wide-on': () => ({ message: '已挂上，但挂的范围比他自己的目录大', hint: '「允许挂上整个共享」开着：他的 Mac 挂到了整个共享（完全信任档的命令行本来就能读到服务端上的这些）' }),
  'server-warn': () => ({ message: '已挂上，但服务端现在连不上他的目录', hint: '服务端要看到这个位置才能换算路径，请检查' }),
  'server-target-missing': () => ({ message: '已挂上，但 NAS 上找不到服务端对应的文件夹（可能被改名或删了）', hint: '服务端要看到这个位置才能换算路径，请检查目录名或符号链接' }),
  'server-target-denied': () => ({ message: '已挂上，但服务端没有权限读他的文件夹', hint: '服务端要能读这个位置才能换算路径，请检查 NAS 权限或服务端账号' }),
  ok: () => ({ message: '已挂上', hint: '' }),
};

const LEVEL_TEXT = { ok: '已挂上', warn: '已挂上但有问题', bad: '没挂上', na: '不适用' };
export const levelText = (level) => LEVEL_TEXT[level] || '';

const msg = (code, p = {}) => ({ code, ...(MEMBER_MESSAGES[code] ? MEMBER_MESSAGES[code](p) : { message: String(code), hint: '' }) });

function fmtTime(ms, now) {
  if (!ms) return '';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return '刚刚';
  if (s < 3600) return Math.round(s / 60) + ' 分钟前';
  if (s < 86400) return Math.round(s / 3600) + ' 小时前';
  return Math.round(s / 86400) + ' 天前';
}

// 一台设备的结论；rank 越小越好，用来在多台 Mac 里挑「最好的那台」
function evalDevice({ dev, account, plan, planRev, report, lastSeen, now }) {
  const online = !!dev.online && dev.tier !== 'off';
  if (!online) {
    return { rank: 9, level: 'bad', ...msg('mac-offline', { lastSeenText: fmtTime(lastSeen || (dev.lastOnlineAt ? Date.parse(dev.lastOnlineAt) : 0), now) }) };
  }
  const am = report?.report?.automount;
  if (!am) return { rank: 6, level: 'bad', ...msg('client-old') };
  const item = (am.items || []).find((x) => x.id === plan.item.id);
  if (!item || (planRev && am.planRev !== planRev)) return { rank: 3, level: 'bad', ...msg('pending') };
  if (item.state === 'ok') {
    const bridgeDirVisible = item.bridgeDirVisible === true;
    if (bridgeDirVisible) return { rank: 1, level: 'ok', mountedOk: true, bridgeDirVisible, ...msg('bridge-dir-visible') };
    if (plan.warn === 'wide') return { rank: 1, level: 'warn', mountedOk: true, ...msg('wide-on') };
    if (plan.warn === 'target-missing') return { rank: 1, level: 'warn', mountedOk: true, ...msg('server-target-missing') };
    if (plan.warn === 'target-denied') return { rank: 1, level: 'warn', mountedOk: true, ...msg('server-target-denied') };
    if (plan.warn === 'server-unreachable') return { rank: 1, level: 'warn', mountedOk: true, ...msg('server-warn') };
    return { rank: 0, level: 'ok', mountedOk: true, ...msg('ok') };
  }
  const p = { mountPoints: item.mountPoints || (item.mountPoint ? [item.mountPoint] : []), nextRetryAt: item.nextRetryAt || '', blockedUntil: item.blockedUntil || '' };
  return { rank: item.state === 'pending' ? 2 : 4, level: 'bad', ...msg(item.state, p) };
}

/**
 * 成员状态表的行。
 *   accounts：[{ id, name, disabled, tier, service }]；devices：Map 账号 id → 他的 Mac 设备 [{ id, name, online, tier?, lastOnlineAt? }]；
 *   reports：Map 设备 id → { receivedAt, report }（成员的最小上报）；lastSeen：Map 设备 id → 毫秒；
 *   plans：Map 账号 id → memberPlan 的结果；planRevs：Map 账号 id → 他当前计划的 rev（对比上报里的 planRev，判断客户端有没有同步）；
 *   macPaths：Map 账号 id → 模板代入后的路径（计划失败时也能显示）；
 *   nasDown：(账号 id) => 服务端现在连不上他的目录所在的 NAS 吗（可无）；
 *   global：{ code, problem? } | null（全员共有的问题：规则没启用、读不到 usersRoot、模板不合法）；
 *   credSet：凭据设了没有；deliveries：{ lastFor(账号 id) }；now：毫秒。
 * → [{ id, name, tier, tierText, device, online, macPath, level, status, code, message, hint, credText, bridgeDirVisible, macMounted }]
 *   macMounted：true / false / null（没有上报）。
 */
export function buildMemberRows({ accounts, devices, reports, lastSeen, plans, planRevs, macPaths, global, credSet, deliveries, now, nasDown = null }) {
  const rows = [];
  for (const a of accounts || []) {
    if (a.service) continue;
    const base = { id: a.id, name: a.name || a.id, tier: a.tier, tierText: a.tier === 'user' ? '普通' : a.trustPending ? '完全信任（待确认）' : '完全信任', device: '', online: false, macPath: macPaths?.get?.(a.id) || '', bridgeDirVisible: false, macMounted: null };
    const last = deliveries?.lastFor?.(a.id);
    const credText = last ? fmtTime(last.at, now) + '下发过' : '';
    const done = (r) => rows.push({ ...base, ...r, status: levelText(r.level), credText });
    if (a.disabled) { done({ level: 'na', ...msg('account-disabled') }); continue; }
    if (a.tier === 'user') { done({ level: 'na', ...msg('tier-user') }); continue; }   // 普通档不挂 NAS：不算已挂上，也不算问题
    if (a.trustPending) { done({ level: 'na', ...msg('trust-pending') }); continue; }   // 待确认的遗留完全信任账号按普通档处理，等管理员确认
    if (global?.code) { done({ level: global.code === 'rule-off' ? 'na' : 'bad', ...msg(global.code, global) }); continue; }
    if (nasDown?.(a.id)) { done({ level: 'bad', ...msg('nas-down') }); continue; }
    const plan = plans?.get?.(a.id);
    if (!plan) { done({ level: 'na', ...msg('locating') }); continue; }
    if (!plan.ok) {
      const locating = plan.code === 'not-located' || plan.code === 'pending';
      done({ level: locating ? 'na' : 'bad', ...msg(locating ? 'locating' : plan.code) });
      continue;
    }
    base.macPath = plan.item.mountPoint;
    if (!credSet) { done({ level: 'bad', ...msg('no-credential') }); continue; }
    const macs = devices?.get?.(a.id) || [];
    if (!macs.length) { done({ level: 'bad', ...msg('no-mac') }); continue; }
    let best = null;
    for (const dev of macs) {
      const e = evalDevice({ dev, account: a, plan, planRev: planRevs?.get?.(a.id) || '', report: reports?.get?.(dev.id) || null, lastSeen: lastSeen?.get?.(dev.id) || 0, now });
      if (!best || e.rank < best.e.rank) best = { e, dev };
    }
    const { e, dev } = best;
    const rep = reports?.get?.(dev.id)?.report?.automount;
    done({
      device: macs.length > 1 ? `${dev.name || dev.id}（共 ${macs.length} 台）` : dev.name || dev.id, online: !!dev.online && dev.tier !== 'off',
      level: e.level, code: e.code, message: e.message, hint: e.hint, bridgeDirVisible: !!e.bridgeDirVisible,
      macMounted: e.mountedOk ? true : rep ? false : null,
    });
  }
  return rows;
}
