import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMemberRows, MEMBER_MESSAGES, levelText } from './member-status.mjs';

const NOW = 1_700_000_000_000;
const ITEM = { id: 'm-7d1e09aa', mountPoint: '/Volumes/alice-7k3m' };
const PLAN_OK = { ok: true, item: ITEM };
const REV = '3f9c2a1b7d004e11';
const A = { id: 'alice-7k3m', name: 'alice', tier: 'pro', disabled: false, service: false };
const MAC1 = { id: 'd-1', name: 'MacBook', online: true };

function rows(over = {}) {
  const a = over.account || A;
  return buildMemberRows({
    accounts: [a],
    devices: new Map([[a.id, over.devices === undefined ? [MAC1] : over.devices]]),
    reports: new Map(Object.entries(over.reports || {})),
    lastSeen: new Map(Object.entries(over.lastSeen || {})),
    plans: new Map([[a.id, over.plan === undefined ? PLAN_OK : over.plan]]),
    planRevs: new Map([[a.id, REV]]),
    macPaths: new Map([[a.id, '/Volumes/alice-7k3m']]),
    global: over.global || null,
    credSet: over.credSet !== false,
    deliveries: { lastFor: () => over.delivery || null },
    now: NOW,
  })[0];
}
const rep = (items, extra = {}) => ({ receivedAt: NOW, report: { automount: { planRev: REV, credRev: 'c', items }, ...extra } });

test('每个原因码都有中文 message', () => {
  for (const code of Object.keys(MEMBER_MESSAGES)) {
    const m = MEMBER_MESSAGES[code]({ problem: '某问题', mountPoints: ['/Volumes/a-1'], tier: 'user', nextRetryAt: 't', lastSeenText: '刚刚' });
    assert.ok(m.message && /[一-龥]/.test(m.message), code);
    assert.equal(typeof m.hint, 'string');
  }
  for (const code of ['rule-off', 'users-root-unknown', 'template-invalid', 'account-disabled', 'server-dir-missing', 'not-network', 'server-unreachable', 'template-mismatch', 'wide-blocked', 'no-credential',
    'no-mac', 'mac-offline', 'client-old', 'pending', 'auth-failed', 'host-unreachable', 'path-missing', 'suffixed', 'duplicate', 'elsewhere', 'mountpoint-taken', 'keychain-locked', 'keychain-error', 'unsupported', 'ejected', 'bridge-dir-visible', 'tier-user', 'nas-down', 'ok']) {
    assert.ok(MEMBER_MESSAGES[code], code);
  }
});

test('服务端这一侧：全员共有的问题、停用、位置问题、没配凭据', () => {
  assert.equal(rows({ global: { code: 'rule-off' } }).code, 'rule-off');
  assert.equal(rows({ global: { code: 'users-root-unknown' } }).level, 'bad');
  const t = rows({ global: { code: 'template-invalid', problem: '模板里必须有 {账号} 占位符' } });
  assert.match(t.message, /占位符/);
  assert.equal(rows({ account: { ...A, disabled: true } }).code, 'account-disabled');
  for (const code of ['server-dir-missing', 'not-network', 'server-unreachable', 'template-mismatch', 'wide-blocked']) {
    const r = rows({ plan: { ok: false, code } });
    assert.equal(r.code, code);
    assert.equal(r.level, 'bad');
    assert.equal(r.status, '没挂上');
  }
  assert.equal(rows({ plan: { ok: false, code: 'not-located' } }).code, 'locating');
  const pend = rows({ plan: { ok: false, code: 'pending' } });
  assert.equal(pend.code, 'locating', '计划尚在定位（pending）应显示为中性「正在定位」');
  assert.equal(pend.level, 'na');
  assert.equal(pend.status, '不适用');
  assert.equal(rows({ credSet: false }).code, 'no-credential');
});

test('设备这一侧：没有 Mac、离线、客户端太旧、还没同步', () => {
  assert.equal(rows({ devices: [] }).code, 'no-mac');
  const off = rows({ devices: [{ ...MAC1, online: false }], lastSeen: { 'd-1': NOW - 5 * 60_000 } });
  assert.equal(off.code, 'mac-offline');
  assert.match(off.message, /5 分钟前/);
  assert.equal(rows({ devices: [{ ...MAC1, tier: 'off' }] }).code, 'mac-offline', '档位关闭按离线算');
  assert.equal(rows({ reports: { 'd-1': { receivedAt: NOW, report: { client: { version: '1' } } } } }).code, 'client-old');
  assert.equal(rows({}).code, 'client-old', '没上报过');
  assert.equal(rows({ reports: { 'd-1': rep([]) } }).code, 'pending');
  const stale = rep([{ id: ITEM.id, state: 'ok' }]);
  stale.report.automount.planRev = 'ffffffffffffffff';
  assert.equal(rows({ reports: { 'd-1': stale } }).code, 'pending', '计划版本没跟上');
});

test('客户端的结果码照实显示；pending 带下次重试；suffixed / duplicate 带挂载点', () => {
  const states = ['auth-failed', 'host-unreachable', 'path-missing', 'mountpoint-taken', 'keychain-locked', 'keychain-error', 'unsupported', 'ejected', 'mount-failed', 'no-credential', 'auth-needed', 'mountpoint-not-allowed'];
  for (const state of states) {
    const r = rows({ reports: { 'd-1': rep([{ id: ITEM.id, state }]) } });
    assert.equal(r.code, state);
    assert.equal(r.level, 'bad');
  }
  const p = rows({ reports: { 'd-1': rep([{ id: ITEM.id, state: 'pending', nextRetryAt: '2026-11-26T09:01:00Z' }]) } });
  assert.match(p.message, /2026-11-26T09:01:00Z/);
  const af = rows({ reports: { 'd-1': rep([{ id: ITEM.id, state: 'auth-failed', blockedUntil: '2026-11-27T12:30:00Z' }]) } });
  assert.match(af.message, /暂停.*2026-11-27T12:30:00Z/);
  const an = rows({ reports: { 'd-1': rep([{ id: ITEM.id, state: 'auth-needed', blockedUntil: '2026-11-27T12:30:00Z' }]) } });
  assert.match(an.message, /暂停.*2026-11-27T12:30:00Z/);
  const s = rows({ reports: { 'd-1': rep([{ id: ITEM.id, state: 'suffixed', mountPoint: '/Volumes/alice-7k3m-1', mountPoints: ['/Volumes/alice-7k3m-1'] }]) } });
  assert.match(s.message, /alice-7k3m-1/);
  assert.match(s.hint, /推出/);
  const d = rows({ reports: { 'd-1': rep([{ id: ITEM.id, state: 'duplicate', mountPoints: ['/Volumes/a', '/Volumes/a-1'] }]) } });
  assert.match(d.message, /\/Volumes\/a、\/Volumes\/a-1/);
});

test('已挂上：ok；.bridge 看得到时叠加一条提示（完全信任档本来就没有隔离，不算问题）', () => {
  const ok = rows({ reports: { 'd-1': rep([{ id: ITEM.id, state: 'ok', bridgeDirVisible: false }]) } });
  assert.equal(ok.code, 'ok');
  assert.equal(ok.level, 'ok');
  assert.equal(ok.status, '已挂上');
  assert.equal(ok.macMounted, true);
  assert.equal(ok.macPath, '/Volumes/alice-7k3m');
  const vis = [{ id: ITEM.id, state: 'ok', bridgeDirVisible: true }];
  const pro = rows({ reports: { 'd-1': rep(vis) } });
  assert.equal(pro.code, 'bridge-dir-visible');
  assert.equal(pro.level, 'ok');
  assert.equal(pro.status, '已挂上');
  assert.equal(pro.bridgeDirVisible, true);
  assert.doesNotMatch(pro.hint, /绕过档位和额度|必须/);
  assert.match(pro.hint, /可选/);
  // wide 开着：已挂上也常驻警告
  const wide = rows({ plan: { ...PLAN_OK, warn: 'wide' }, reports: { 'd-1': rep([{ id: ITEM.id, state: 'ok' }]) } });
  assert.equal(wide.code, 'wide-on');
  assert.equal(wide.level, 'warn');
  // 成员侧区分 target-missing 与 target-denied，不显示成「连不上」
  const missWarn = rows({ plan: { ...PLAN_OK, warn: 'target-missing' }, reports: { 'd-1': rep([{ id: ITEM.id, state: 'ok' }]) } });
  assert.equal(missWarn.level, 'warn');
  assert.match(missWarn.message, /没有|找不到/);
  assert.doesNotMatch(missWarn.message, /连不上/);
  const denWarn = rows({ plan: { ...PLAN_OK, warn: 'target-denied' }, reports: { 'd-1': rep([{ id: ITEM.id, state: 'ok' }]) } });
  assert.equal(denWarn.level, 'warn');
  assert.match(denWarn.message, /没有权限/);
  assert.doesNotMatch(denWarn.message, /连不上/);
  const missPlan = rows({ plan: { ok: false, code: 'target-missing' } });
  assert.equal(missPlan.code, 'target-missing');
  assert.match(missPlan.message, /NAS 能连上/);
  assert.doesNotMatch(missPlan.message, /连不上/);
  const denPlan = rows({ plan: { ok: false, code: 'target-denied' } });
  assert.equal(denPlan.code, 'target-denied');
  assert.match(denPlan.message, /没有权限/);
  assert.doesNotMatch(denPlan.message, /连不上/);
});

test('一个成员有多台 Mac：选最好的那台', () => {
  const mac2 = { id: 'd-2', name: 'Mini', online: true };
  const mac3 = { id: 'd-3', name: 'Old', online: false };
  const r = rows({
    devices: [MAC1, mac2, mac3],
    reports: { 'd-1': rep([{ id: ITEM.id, state: 'auth-failed' }]), 'd-2': rep([{ id: ITEM.id, state: 'ok' }]) },
  });
  assert.equal(r.code, 'ok');
  assert.match(r.device, /Mini/);
  assert.match(r.device, /共 3 台/);
  // 都不行时，在线的排在离线前面
  const r2 = rows({ devices: [mac3, MAC1], reports: { 'd-1': rep([{ id: ITEM.id, state: 'host-unreachable' }]) } });
  assert.equal(r2.code, 'host-unreachable');
});

test('凭据列：下发过就写多久以前；没下发过留空；服务账号不列', () => {
  assert.equal(rows({}).credText, '');
  assert.match(rows({ delivery: { at: NOW - 2 * 3600_000 } }).credText, /2 小时前下发过/);
  const list = buildMemberRows({ accounts: [{ ...A, service: true }], devices: new Map(), reports: new Map(), plans: new Map(), now: NOW });
  assert.deepEqual(list, []);
});

test('表里没有任何凭据内容', () => {
  const r = rows({ delivery: { at: NOW, rev: 'REVSECRET' }, reports: { 'd-1': rep([{ id: ITEM.id, state: 'ok' }]) } });
  assert.doesNotMatch(JSON.stringify(r), /REVSECRET|password/i);
  assert.equal(levelText('ok'), '已挂上');
});

test('普通档成员：不管计划和上报是什么，一律「普通档：不需要挂载」，level na（不算已挂上也不算问题）', () => {
  const r = rows({ account: { ...A, tier: 'user' }, reports: { 'd-1': rep([{ id: ITEM.id, state: 'ok' }]) } });
  assert.equal(r.code, 'tier-user');
  assert.equal(r.level, 'na');
  assert.equal(r.status, '不适用');
  assert.equal(r.message, '普通档：不需要挂载');
  assert.match(r.hint, /沙箱/);
  assert.equal(r.device, '');
  assert.equal(rows({ account: { ...A, tier: 'user' }, devices: [] }).code, 'tier-user', '没有 Mac 也不报「没有 Mac」');
});

test('服务端连不上他的目录所在的 NAS：标红 nas-down，排在计划之前；普通档和停用的不受影响', () => {
  const mk = (account) => buildMemberRows({
    accounts: [account], devices: new Map([[account.id, [MAC1]]]), reports: new Map(), lastSeen: new Map(), plans: new Map([[account.id, PLAN_OK]]),
    planRevs: new Map(), macPaths: new Map(), global: null, credSet: true, deliveries: { lastFor: () => null }, now: NOW, nasDown: () => true,
  })[0];
  const r = mk(A);
  assert.equal(r.code, 'nas-down');
  assert.equal(r.level, 'bad');
  assert.match(r.message, /连不上 NAS/);
  assert.equal(mk({ ...A, tier: 'user' }).code, 'tier-user');
  assert.equal(mk({ ...A, disabled: true }).code, 'account-disabled');
});

test('trustPending 账号：「完全信任待管理员确认」，不算问题（level na），先于全员问题和设备问题', () => {
  const r = rows({ account: { ...A, trustPending: true }, global: { code: 'template-invalid', problem: 'x' } });
  assert.equal(r.code, 'trust-pending');
  assert.equal(r.level, 'na');
  assert.match(r.message, /完全信任待管理员确认/);
  assert.match(r.tierText, /待确认/);
  assert.equal(rows({ account: { ...A, trustPending: true, disabled: true } }).code, 'account-disabled');
  assert.equal(rows({ account: { ...A, trustPending: true, tier: 'user' } }).code, 'tier-user');
});

test('会按退避重试的状态也显示下次重试时间（host-unreachable / mount-failed / keychain-locked）', () => {
  const at = '2026-11-26T09:01:00Z';
  for (const state of ['host-unreachable', 'mount-failed', 'keychain-locked']) {
    const r = rows({ reports: { 'd-1': rep([{ id: ITEM.id, state, nextRetryAt: at }]) } });
    assert.equal(r.code, state);
    assert.match(r.message, /下次重试：2026-11-26T09:01:00Z/, state);
    assert.doesNotMatch(rows({ reports: { 'd-1': rep([{ id: ITEM.id, state }]) } }).message, /下次重试/, state);
  }
});
