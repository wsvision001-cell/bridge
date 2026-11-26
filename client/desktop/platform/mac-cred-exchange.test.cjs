'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { makeRequest } = require('./mac-cred-exchange.cjs');

// ---- 共用样例 2（设计稿 §8.7）：固定私钥 + 固定 salt / iv；data / tag 是按 §8.4 的算法算出来的，
// 服务端包（A 包）生成的向量必须和它逐字相同，对不上就是两边算法有出入 ----
const PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const keyOf = (hex) => {
  const privateKey = crypto.createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(hex, 'hex')]), format: 'der', type: 'pkcs8' });
  return { privateKey, publicKey: crypto.createPublicKey(privateKey) };
};
const CLIENT_D = '11'.repeat(32);
const REV = 'Hk2m9QxTzv0aB1cD';
const VECTOR = {
  v: 1, rev: REV, alg: 'x25519-hkdf-sha256-aes256gcm',
  pub: 'D6poTtKIZ7l_Smot7l34zpdOdrcBjj8iocTPJnhXDyA',
  salt: 'MzMzMzMzMzMzMzMzMzMzMw', iv: 'RERERERERERERERE',
  tag: 'l78S9qBzA_8CmtdD29UOhg',
  data: 'Jl4BZxUJTwpPtjhZuBifX6CYaS607MBN-rSIc1a38m1IsJ5CzNec0jrwMMNolHY4B4PWMZjrP1fA6NPnynsDNO8',
};
const PLAIN = { user: 'bridge-member', password: 'p a"s\\s中文', domain: '' };

// 服务端一侧的参考实现（只给这个测试对照用）
function seal({ clientPubX, rev, plain, salt = crypto.randomBytes(16), iv = crypto.randomBytes(12), server = crypto.generateKeyPairSync('x25519') }) {
  const theirs = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: clientPubX }, format: 'jwk' });
  const shared = crypto.diffieHellman({ privateKey: server.privateKey, publicKey: theirs });
  const key = Buffer.from(crypto.hkdfSync('sha256', shared, salt, 'bridge-mac-credential/v1/' + rev, 32));
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(rev));
  const data = Buffer.concat([cipher.update(JSON.stringify(plain), 'utf8'), cipher.final()]);
  return {
    v: 1, rev, alg: 'x25519-hkdf-sha256-aes256gcm', pub: server.publicKey.export({ format: 'jwk' }).x,
    salt: salt.toString('base64url'), iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'), data: data.toString('base64url'),
  };
}

test('固定向量：用固定私钥能解开，明文逐字相同（含空格 / 引号 / 反斜杠 / 中文）', () => {
  const req = makeRequest({ rev: REV, keyPair: keyOf(CLIENT_D) });
  assert.deepEqual(req.body, { v: 1, rev: REV, pub: 'e06Qm75__kTEZaIgA31gjuNYl9Me-XLwf3SJLLD3PxM' });
  assert.deepEqual(req.open(VECTOR), PLAIN);
});

test('参考实现与固定向量一致（算法没写偏）', () => {
  const sealed = seal({
    clientPubX: 'e06Qm75__kTEZaIgA31gjuNYl9Me-XLwf3SJLLD3PxM', rev: REV, plain: PLAIN,
    salt: Buffer.alloc(16, 0x33), iv: Buffer.alloc(12, 0x44), server: keyOf('22'.repeat(32)),
  });
  assert.deepEqual(sealed, VECTOR);
});

test('随机密钥往返：请求体公钥是 43 个字符，每次都不同', () => {
  const a = makeRequest({ rev: REV });
  const b = makeRequest({ rev: REV });
  assert.equal(a.body.pub.length, 43);
  assert.notEqual(a.body.pub, b.body.pub);
  assert.deepEqual(a.open(seal({ clientPubX: a.body.pub, rev: REV, plain: PLAIN })), PLAIN);
});

test('篡改任何一项都解不开：tag、data、rev、算法、公钥', () => {
  const flip = (s) => (s[0] === 'A' ? 'B' : 'A') + s.slice(1);
  for (const [name, patch] of [
    ['tag', { tag: flip(VECTOR.tag) }],
    ['data', { data: flip(VECTOR.data) }],
    ['rev', { rev: 'otherRev' }],
    ['alg', { alg: 'none' }],
    ['pub', { pub: flip(VECTOR.pub) }],
    ['salt', { salt: flip(VECTOR.salt) }],
  ]) {
    const req = makeRequest({ rev: REV, keyPair: keyOf(CLIENT_D) });
    assert.throws(() => req.open({ ...VECTOR, ...patch }), /凭据响应不可用/, name);
  }
});

test('字段缺失、长度不对、不是对象都抛错；错误文字里没有明文也没有密文', () => {
  for (const bad of [null, 'x', {}, { ...VECTOR, salt: 'AAAA' }, { ...VECTOR, iv: '' }, { ...VECTOR, data: 5 }, { ...VECTOR, pub: 'short' }]) {
    const req = makeRequest({ rev: REV, keyPair: keyOf(CLIENT_D) });
    assert.throws(() => req.open(bad), (e) => /凭据响应不可用/.test(e.message) && !e.message.includes(VECTOR.data) && !e.message.includes('中文'));
  }
});

test('解完以后不再持有私钥：同一个请求第二次 open 一定失败，成败都一样', () => {
  const ok = makeRequest({ rev: REV, keyPair: keyOf(CLIENT_D) });
  assert.deepEqual(ok.open(VECTOR), PLAIN);
  assert.throws(() => ok.open(VECTOR), /已经用过/);
  const failed = makeRequest({ rev: REV, keyPair: keyOf(CLIENT_D) });
  assert.throws(() => failed.open({ ...VECTOR, alg: 'x' }));
  assert.throws(() => failed.open(VECTOR), /已经用过/);
  const dropped = makeRequest({ rev: REV, keyPair: keyOf(CLIENT_D) });
  dropped.discard();
  assert.throws(() => dropped.open(VECTOR), /已经用过/);
});

test('明文缺用户名或密码时抛错', () => {
  const req = makeRequest({ rev: REV });
  const sealed = seal({ clientPubX: req.body.pub, rev: REV, plain: { user: 'u', password: '' } });
  assert.throws(() => req.open(sealed), /凭据响应不可用/);
});

test('没有 rev 不让建请求', () => {
  assert.throws(() => makeRequest({}), /rev/);
});

test('X25519 共享秘密全零（对端给了小阶点）一律拒绝，不继续派生密钥；错误文字里没有明文', () => {
  const real = crypto.diffieHellman;
  crypto.diffieHellman = () => Buffer.alloc(32);
  try {
    const req = makeRequest({ rev: REV, keyPair: keyOf(CLIENT_D) });
    assert.throws(() => req.open(VECTOR), (e) => /共享秘密/.test(e.message) && !e.message.includes('中文'));
  } finally { crypto.diffieHellman = real; }
});
