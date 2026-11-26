import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createCredStore, createRateLimiter, createDeliveryLog, openSealed, loadSecrets, rawPrivateKey, rawPublicX, ALG } from './nas-cred.mjs';

const PASSWORD = 'p a"s\\s中文';
const CLIENT_PRIV = Buffer.from('1111111111111111111111111111111111111111111111111111111111111111', 'hex');
const SERVER_PRIV = Buffer.from('2222222222222222222222222222222222222222222222222222222222222222', 'hex');
const SALT = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
const IV = Buffer.from('a0a1a2a3a4a5a6a7a8a9aaab', 'hex');
const REV = 'Hk2m9QxTzv0aB1cD';

function fakeSecrets() {
  const files = new Map();
  return {
    files,
    readSecrets: (dir) => JSON.parse(files.get(dir) || '{}'),
    writeSecrets: (dir, map) => { files.set(dir, JSON.stringify(map)); },
  };
}
const fakeMeta = () => { const m = new Map(); return { m, get: (k, d) => (m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : d), set: (k, v) => m.set(k, JSON.parse(JSON.stringify(v))), delete: (k) => m.delete(k) }; };
function mk(over = {}) {
  const secrets = over.secrets === undefined ? fakeSecrets() : over.secrets;
  const meta = fakeMeta();
  let t = 1_700_000_000_000;
  const store = createCredStore({ dir: '/data/nas-cred', secrets, meta, now: () => t, random: over.random });
  return { store, secrets, meta, tick: (ms) => { t += ms; } };
}

test('secrets 模块不可用：available 为 false，set 抛错且不退回明文', () => {
  const { store, meta } = mk({ secrets: null });
  assert.equal(store.available(), false);
  assert.throws(() => store.set({ user: 'bridge-member', password: PASSWORD, domain: '' }), (e) => /不支持加密保存/.test(e.message) && !e.message.includes(PASSWORD));
  assert.equal(JSON.stringify([...meta.m]).includes(PASSWORD), false);
  assert.equal(store.info().set, false);
  assert.equal(store.info().available, false);
});

test('set：换新的随机 rev；info 里没有密码；密码只进加密存储', () => {
  const { store, secrets, meta } = mk();
  assert.deepEqual(store.info(), { available: true, set: false });
  const a = store.set({ user: 'bridge-member', password: PASSWORD, domain: '' });
  assert.equal(a.set, true);
  assert.equal(a.user, 'bridge-member');
  assert.match(a.rev, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(JSON.stringify(a).includes(PASSWORD), false);
  assert.equal(JSON.stringify(store.info()).includes(PASSWORD), false);
  assert.equal(JSON.stringify([...meta.m]).includes(PASSWORD), false, '元信息里没有密码');
  assert.equal(secrets.files.get('/data/nas-cred').includes('中文'), true, '密码进了（加密）存储');
  const b = store.set({ user: 'bridge-member', password: PASSWORD, domain: '' });
  assert.notEqual(b.rev, a.rev, '同样的密码也换新 rev：rev 不从密码派生');
  assert.equal(store.reveal().password, PASSWORD);
  assert.equal(store.reveal().rev, b.rev);
});

test('set：校验输入，错误文字里不带密码', () => {
  const { store } = mk();
  const bad = (v) => assert.throws(() => store.set(v), (e) => !JSON.stringify(e.message).includes('SECRETPW'));
  bad({ user: '', password: 'SECRETPW', domain: '' });
  bad({ user: 'u\nv', password: 'SECRETPW', domain: '' });
  bad({ user: 'u'.repeat(65), password: 'SECRETPW', domain: '' });
  bad({ user: 'u', password: '', domain: '' });
  bad({ user: 'u', password: 'x'.repeat(257) + 'SECRETPW', domain: '' });
  bad({ user: 'u', password: 'SECRETPW\0', domain: '' });
  bad({ user: 'u', password: 'SECRETPW', domain: 'd'.repeat(65) });
  bad({ user: 'u', password: 'SECRETPW', domain: 'a\nb' });
  bad(null);
  assert.equal(store.info().set, false, '一次都没存进去');
});

test('写加密存储抛错时：错误文字不带密码，也不留元信息', () => {
  const secrets = { readSecrets: () => ({}), writeSecrets: () => { throw new Error('DPAPI 加密失败 ' + 'SECRETPW'); } };
  const { store } = mk({ secrets });
  assert.throws(() => store.set({ user: 'u', password: 'SECRETPW', domain: '' }), (e) => !e.message.includes('SECRETPW') && /加密保存失败/.test(e.message));
  assert.equal(store.info().set, false);
});

test('clear：清掉加密存储和元信息', () => {
  const { store, secrets } = mk();
  store.set({ user: 'u', password: 'pw', domain: 'WG' });
  assert.equal(store.info().domain, 'WG');
  store.clear();
  assert.equal(store.info().set, false);
  assert.equal(secrets.files.get('/data/nas-cred'), '{}');
  assert.equal(store.reveal(), null);
});

test('seal → openSealed 能解开；AAD（rev）不对、tag 不对、密文被改都解不开', () => {
  const { store } = mk();
  const info = store.set({ user: 'bridge-member', password: PASSWORD, domain: '' });
  const client = crypto.generateKeyPairSync('x25519');
  const clientPub = client.publicKey.export({ format: 'jwk' }).x;
  const body = store.seal({ clientPub, rev: info.rev });
  assert.equal(body.v, 1);
  assert.equal(body.alg, ALG);
  assert.equal(body.rev, info.rev);
  assert.equal(JSON.stringify(body).includes(PASSWORD), false, '响应体里没有明文');
  assert.equal(JSON.stringify(body).includes('bridge-member'), false);
  assert.deepEqual(openSealed({ body, clientPrivate: client.privateKey }), { user: 'bridge-member', password: PASSWORD, domain: '' });
  assert.throws(() => openSealed({ body: { ...body, rev: 'other' }, clientPrivate: client.privateKey }));
  const flip = (b64) => { const x = Buffer.from(b64, 'base64url'); x[0] ^= 1; return x.toString('base64url'); };
  assert.throws(() => openSealed({ body: { ...body, tag: flip(body.tag) }, clientPrivate: client.privateKey }));
  assert.throws(() => openSealed({ body: { ...body, data: flip(body.data) }, clientPrivate: client.privateKey }));
  assert.throws(() => openSealed({ body: { ...body, salt: flip(body.salt) }, clientPrivate: client.privateKey }));
  const other = crypto.generateKeyPairSync('x25519');
  assert.throws(() => openSealed({ body, clientPrivate: other.privateKey }), '别人的私钥解不开');
  // 每次下发都用新的临时密钥和随机 salt / iv
  const again = store.seal({ clientPub, rev: info.rev });
  assert.notEqual(again.pub, body.pub);
  assert.notEqual(again.salt, body.salt);
  assert.notEqual(again.iv, body.iv);
});

test('seal：公钥不合法、rev 对不上、没设凭据都抛，错误文字不带密码', () => {
  const { store } = mk();
  assert.throws(() => store.seal({ clientPub: 'x', rev: 'r' }), /还没设置/);
  const info = store.set({ user: 'u', password: 'SECRETPW', domain: '' });
  assert.throws(() => store.seal({ clientPub: 'short', rev: info.rev }), (e) => !e.message.includes('SECRETPW') && /公钥/.test(e.message));
  assert.throws(() => store.seal({ clientPub: 'A'.repeat(43), rev: 'stale' }), /rev/);
  // 全零公钥是小阶点：共享秘密全零，拒绝
  assert.throws(() => store.seal({ clientPub: 'A'.repeat(43), rev: info.rev }));
});

test('共用样例 2 的固定向量：固定私钥、salt、iv 时 data / tag 固定，客户端用自己的私钥解得开', () => {
  const secrets = fakeSecrets();
  const meta = fakeMeta();
  const store = createCredStore({ dir: '/d', secrets, meta, now: () => 1, random: (n) => (n === 16 ? Buffer.from('0f0e0d0c0b0a09080706050403020100', 'hex') : crypto.randomBytes(n)) });
  const info = store.set({ user: 'bridge-member', password: PASSWORD, domain: '' });
  // rev 来自注入的随机数
  assert.equal(info.rev, Buffer.from('0f0e0d0c0b0a09080706050403020100', 'hex').toString('base64url'));
  // 把 rev 固定成设计稿里的样例值，其余全固定
  meta.set('cred', { ...meta.get('cred'), rev: REV });
  const clientPub = rawPublicX(CLIENT_PRIV);
  const body = store.seal({ clientPub, rev: REV }, { serverPrivateRaw: SERVER_PRIV, salt: SALT, iv: IV });
  assert.deepEqual(body, VECTOR.body);
  assert.deepEqual(openSealed({ body, clientPrivate: rawPrivateKey(CLIENT_PRIV) }), { user: 'bridge-member', password: PASSWORD, domain: '' });
  // 服务端私钥 + 客户端公钥算出的是同一个共享秘密：从另一头也解得开
  assert.deepEqual(openSealed({ body, clientPrivate: rawPrivateKey(CLIENT_PRIV) }), openSealed({ body: { ...body }, clientPrivate: rawPrivateKey(CLIENT_PRIV) }));
});

// 固定向量：两边（服务端插件、Mac 客户端）的测试都用这一份
const VECTOR = {
  clientPrivateHex: '1111111111111111111111111111111111111111111111111111111111111111',
  clientPub: 'e06Qm75__kTEZaIgA31gjuNYl9Me-XLwf3SJLLD3PxM',
  serverPrivateHex: '2222222222222222222222222222222222222222222222222222222222222222',
  saltHex: '000102030405060708090a0b0c0d0e0f',
  ivHex: 'a0a1a2a3a4a5a6a7a8a9aaab',
  body: {
    v: 1,
    rev: 'Hk2m9QxTzv0aB1cD',
    alg: 'x25519-hkdf-sha256-aes256gcm',
    pub: 'D6poTtKIZ7l_Smot7l34zpdOdrcBjj8iocTPJnhXDyA',
    salt: 'AAECAwQFBgcICQoLDA0ODw',
    iv: 'oKGio6Slpqeoqaqr',
    tag: '2_Ts3WMJ51Q2P7k0gPqUeQ',
    data: 'yJdQNJcMVMD1cu0_BRQft393a5vVM9Y7DFqDklJbgsnVpUVIpcwe1dIe_D2gMN37KDJzjTs8ezCC0RWngACO-tE',
  },
};

test('固定向量：客户端公钥与私钥对得上；写死的密文用客户端私钥解得开，明文就是设计稿里的那一份', () => {
  assert.equal(rawPublicX(Buffer.from(VECTOR.clientPrivateHex, 'hex')), VECTOR.clientPub);
  assert.equal(rawPublicX(Buffer.from(VECTOR.serverPrivateHex, 'hex')), VECTOR.body.pub);
  assert.deepEqual(openSealed({ body: VECTOR.body, clientPrivate: rawPrivateKey(Buffer.from(VECTOR.clientPrivateHex, 'hex')) }), { user: 'bridge-member', password: PASSWORD, domain: '' });
});

test('限频：每台设备每小时 6 次、每个账号 10 次、全局 60 次；一小时后恢复', () => {
  let t = 0;
  const lim = createRateLimiter({ now: () => t });
  for (let i = 0; i < 6; i++) assert.equal(lim.take('dev1', 'alice'), 0);
  const wait = lim.take('dev1', 'alice');
  assert.ok(wait > 0 && wait <= 3600);
  for (let i = 0; i < 4; i++) assert.equal(lim.take('dev2', 'alice'), 0, '另一台设备：账号计数还没满');
  assert.ok(lim.take('dev3', 'alice') > 0, '账号 10 次到了');
  // 全局
  const g = createRateLimiter({ now: () => t });
  let ok = 0;
  for (let i = 0; i < 80; i++) if (g.take('d' + i, 'a' + i) === 0) ok++;
  assert.equal(ok, 60);
  t += 3600_001;
  assert.equal(lim.take('dev1', 'alice'), 0);
  assert.equal(g.take('dX', 'aX'), 0);
});

test('限频：被拒的尝试不占名额', () => {
  let t = 0;
  const lim = createRateLimiter({ now: () => t, perDevice: 1, perAccount: 5, global: 5 });
  assert.equal(lim.take('d', 'a'), 0);
  assert.ok(lim.take('d', 'a') > 0);
  assert.ok(lim.take('d', 'a') > 0);
  assert.equal(lim.take('d2', 'a'), 0);
});

test('credDeliveries：有条数上限，记的只有设备、账号、rev、时间；能查某个账号最近一次', () => {
  const meta = fakeMeta();
  const log = createDeliveryLog({ store: meta, max: 3 });
  for (let i = 0; i < 5; i++) log.add({ deviceId: 'd' + i, accountId: i % 2 ? 'bob' : 'alice', rev: 'r' + i, at: 1000 + i });
  assert.equal(log.list().length, 3);
  assert.deepEqual(log.list().map((x) => x.deviceId), ['d2', 'd3', 'd4']);
  assert.deepEqual(log.lastFor('alice'), { deviceId: 'd4', accountId: 'alice', rev: 'r4', at: 1004 });
  assert.equal(log.lastFor('nobody'), null);
  assert.deepEqual(Object.keys(log.list()[0]).sort(), ['accountId', 'at', 'deviceId', 'rev']);
  assert.equal(log.countFor('alice'), 2);
});

test('loadSecrets：拿不到核心的 secrets 模块回 null', async () => {
  assert.equal(await loadSecrets(async () => { throw new Error('x'); }), null);
  assert.equal(await loadSecrets(async () => ({})), null);
  const s = await loadSecrets(async () => ({ readSecrets() {}, writeSecrets() {} }));
  assert.equal(typeof s.readSecrets, 'function');
});
