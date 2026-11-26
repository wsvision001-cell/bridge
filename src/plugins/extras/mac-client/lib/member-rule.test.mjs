import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTemplate, instantiate, memberRules, buildUserAreas, fenceFor, deniedServer, ACCOUNT_ID_RE } from './member-rule.mjs';
import { parsePath, formatPath, translatePath, normalizeRules } from './paths.mjs';

const P = (s) => parsePath(s);
const ROOT = 'D:\\bridge\\users';
const SYS = 'D:\\bridge\\users\\_system';

test('parseTemplate：合法的模板', () => {
  let t = parseTemplate('/Volumes/{账号}');
  assert.equal(t.ok, true);
  assert.deepEqual(t.segs, ['Volumes', '{账号}']);
  assert.equal(t.at, 1);
  assert.equal(t.endsWithId, true);
  t = parseTemplate('/Volumes/S/bridge-users/{account}');
  assert.equal(t.ok, true);
  assert.equal(t.at, 3);
  t = parseTemplate('/Volumes/{账号}/sub');
  assert.equal(t.ok, true);
  assert.equal(t.endsWithId, false);
});

test('parseTemplate：不合法的模板各给原因', () => {
  for (const bad of ['', '   ', '/Volumes/share', '/Volumes/{账号}/{账号}', '/Volumes/{账号}/{account}', '/Volumes/x-{账号}', '{账号}', 'Volumes/{账号}',
    '/', '/Volumes/../{账号}', '/Volumes/{foo}/{账号}', 'D:\\x\\{账号}', '\\\\nas\\s\\{账号}', '/Volumes/{账号}\0']) {
    const t = parseTemplate(bad);
    assert.equal(t.ok, false, JSON.stringify(bad));
    assert.ok(t.problem, JSON.stringify(bad));
  }
  assert.equal(parseTemplate(42).ok, false);
});

test('instantiate：代入账号 id；不合格的 id 回 null', () => {
  const t = parseTemplate('/Volumes/S/bridge-users/{账号}');
  assert.equal(formatPath(instantiate(t, 'alice-7k3m')), '/Volumes/S/bridge-users/alice-7k3m');
  for (const bad of ['_system', '-x', 'A大写', '', 'a', 'a b', 'a/b', '..', null, undefined, 'x'.repeat(65)]) assert.equal(instantiate(t, bad), null, String(bad));
  assert.ok(ACCOUNT_ID_RE.test('alice-7k3m'));
  assert.equal(instantiate({ ok: false }, 'alice'), null);
});

test('memberRules：每个写法一条，原写法排第一，带 member 标记', () => {
  const t = parseTemplate('/Volumes/{账号}');
  const rules = memberRules({ tpl: t, id: 'alice-7k3m', spellings: [ROOT + '\\alice-7k3m', '\\\\nas\\s\\users\\alice-7k3m'] });
  assert.equal(rules.length, 2);
  assert.equal(formatPath(rules[0].server), 'D:\\bridge\\users\\alice-7k3m');
  assert.equal(formatPath(rules[1].server), '\\\\nas\\s\\users\\alice-7k3m');
  assert.equal(formatPath(rules[0].mac), '/Volumes/alice-7k3m');
  assert.equal(rules[0].member, true);
  assert.equal(rules[0].device, '');
  assert.equal(rules[0].n, 0);
  assert.deepEqual(memberRules({ tpl: t, id: '_system', spellings: [SYS] }), []);
  assert.deepEqual(memberRules({ tpl: { ok: false }, id: 'alice', spellings: [ROOT] }), []);
});

const areas = buildUserAreas({ root: ROOT, system: SYS, rootUnc: '\\\\nas\\s\\users', memberUnc: { 'carol-1': '\\\\nas\\carol-1' } });

test('buildUserAreas：usersRoot、_system 的原写法和 UNC 写法，个别成员目录另算', () => {
  const text = areas.list.map(formatPath).sort();
  assert.deepEqual(text, ['D:\\bridge\\users', 'D:\\bridge\\users\\_system', '\\\\nas\\carol-1', '\\\\nas\\s\\users', '\\\\nas\\s\\users\\_system'].sort());
  assert.equal(buildUserAreas({ root: ROOT }).list.length, 2);
});

test('围栏：自己的目录放行；自己的 .bridge 与其下拒绝', () => {
  const f = fenceFor({ areas, id: 'alice' });
  assert.equal(deniedServer(P(ROOT + '\\alice'), f), false);
  assert.equal(deniedServer(P(ROOT + '\\alice\\proj\\a.txt'), f), false);
  assert.equal(deniedServer(P(ROOT + '\\alice\\.bridge'), f), true);
  assert.equal(deniedServer(P(ROOT + '\\alice\\.BRIDGE\\routines.json'), f), true);
  assert.equal(deniedServer(P(ROOT + '\\alice\\.bridgeish\\x'), f), false, '只拦整段 .bridge');
});

test('围栏：别人的目录、_system、usersRoot 本身都拒绝；users\\alice 不误伤 users\\alice2', () => {
  const f = fenceFor({ areas, id: 'alice' });
  assert.equal(deniedServer(P(ROOT + '\\bob\\x'), f), true);
  assert.equal(deniedServer(P(SYS), f), true);
  assert.equal(deniedServer(P(SYS + '\\users.json'), f), true);
  assert.equal(deniedServer(P(ROOT), f), true);
  assert.equal(deniedServer(P(ROOT + '\\alice2\\x'), f), true, '别人的 alice2 照样拒绝');
  const f2 = fenceFor({ areas, id: 'alice2' });
  assert.equal(deniedServer(P(ROOT + '\\alice2\\x'), f2), false);
  assert.equal(deniedServer(P(ROOT + '\\alice\\x'), f2), true);
});

test('围栏：UNC 写法和原写法都管用；一人一个共享也管用；无关路径放行', () => {
  const f = fenceFor({ areas, id: 'alice' });
  assert.equal(deniedServer(P('\\\\NAS\\S\\users\\alice\\x'), f), false);
  assert.equal(deniedServer(P('\\\\nas\\s\\users\\bob'), f), true);
  assert.equal(deniedServer(P('\\\\nas\\s\\users\\_system\\sessions'), f), true);
  assert.equal(deniedServer(P('\\\\nas\\carol-1\\x'), f), true, '别的成员的一人一个共享');
  const fc = fenceFor({ areas, id: 'carol-1' });
  assert.equal(deniedServer(P('\\\\nas\\carol-1\\x'), fc), false);
  assert.equal(deniedServer(P('\\\\nas\\carol-1\\.bridge\\x'), fc), true);
  assert.equal(deniedServer(P('E:\\projects\\p1'), f), false);
  assert.equal(deniedServer(P('\\\\nas\\other\\x'), f), false);
  // 成员自己的 UNC 写法：即使目录是链接指向别处，自己的写法也算自己的
  assert.equal(deniedServer(P('D:\\bridge'), f), false, '上级目录本身不属于用户区');
});

test("围栏：areas 为 '*'（读不到 usersRoot）时全部拒绝", () => {
  const f = fenceFor({ areas: '*', id: 'alice' });
  assert.equal(deniedServer(P('E:\\projects\\p1'), f), true);
  assert.equal(f.denies(P(ROOT + '\\alice')), true);
  assert.equal(fenceFor({ areas: '*', id: 'alice' }).areas, '*');
});

test('围栏对象：自己的写法含原写法、按根推出的 UNC 写法、单独定位到的 UNC 写法', () => {
  const f = fenceFor({ areas, id: 'carol-1' });
  assert.deepEqual(f.self.map(formatPath).sort(), ['D:\\bridge\\users\\carol-1', '\\\\nas\\carol-1', '\\\\nas\\s\\users\\carol-1'].sort());
});

test('translatePath 带围栏：auto / mac / server 三个方向都拒绝别人的目录与 _system，回 denied', () => {
  const f = fenceFor({ areas, id: 'alice' });
  const { rules } = normalizeRules([
    { server: 'D:\\bridge', mac: '/Volumes/bridge' },
    { server: '\\\\nas\\s', mac: '/Volumes/s' },
  ]);
  const own = memberRules({ tpl: parseTemplate('/Volumes/{账号}'), id: 'alice', spellings: [ROOT + '\\alice'] });
  const all = [...own, ...rules];
  // 去 Mac
  let r = translatePath(ROOT + '\\bob\\x', all, { to: 'mac', fence: f });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'denied');
  r = translatePath(SYS + '\\users.json', all, { to: 'auto', fence: f });
  assert.equal(r.reason, 'denied');
  // 回服务端：Mac 路径换出来是别人的目录
  r = translatePath('/Volumes/bridge/users/bob/x', all, { to: 'server', fence: f });
  assert.equal(r.reason, 'denied');
  r = translatePath('/Volumes/s/users/_system', all, { to: 'auto', fence: f });
  assert.equal(r.reason, 'denied');
  // 自己的目录照常
  r = translatePath(ROOT + '\\alice\\a.txt', all, { to: 'mac', fence: f });
  assert.equal(r.ok, true);
  assert.equal(r.result, '/Volumes/alice/a.txt');
  r = translatePath('/Volumes/alice/a.txt', all, { to: 'server', fence: f });
  assert.equal(r.result, ROOT + '\\alice\\a.txt');
  // .bridge 不换
  assert.equal(translatePath(ROOT + '\\alice\\.bridge\\x', all, { to: 'mac', fence: f }).reason, 'denied');
  assert.equal(translatePath('/Volumes/alice/.bridge/x', all, { to: 'server', fence: f }).reason, 'denied');
  // 没有围栏（主机会话）：照旧
  assert.equal(translatePath(ROOT + '\\bob\\x', all, { to: 'mac' }).ok, true);
});

test('translatePath：一个候选被拒、另一个放行时选放行的；others 也过围栏', () => {
  const f = fenceFor({ areas, id: 'alice' });
  const { rules } = normalizeRules([
    { server: 'D:\\bridge\\users', mac: '/Volumes/u', device: 'd1' },
    { server: 'D:\\bridge\\users\\alice', mac: '/Volumes/u/alice', device: 'd2' },
    { server: 'D:\\bridge\\users\\bob', mac: '/Volumes/u/alice', device: 'd3' },
  ]);
  // Mac 路径 /Volumes/u/alice/x：候选有 d1（→ users\alice\x，放行）、d2、d3（→ users\bob\x，被拒）
  const r = translatePath('/Volumes/u/alice/x', rules, { to: 'server', fence: f });
  assert.equal(r.ok, true);
  assert.equal(r.result, 'D:\\bridge\\users\\alice\\x');
  for (const o of r.others || []) assert.doesNotMatch(o.result, /bob/);
});

test('translatePath：fence 为 null 时和原来一模一样（不带 fence 参数）', () => {
  const { rules } = normalizeRules([{ server: 'D:\\work', mac: '/Volumes/work' }]);
  assert.deepEqual(translatePath('D:\\work\\a', rules, { to: 'mac' }), translatePath('D:\\work\\a', rules, { to: 'mac', fence: null }));
});
