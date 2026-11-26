'use strict';

// 客户端一侧的凭据交换（设计稿 §5.3、§8.4）：每次请求现生成一对 X25519 临时密钥，
// 服务端用它的临时密钥算出共享秘密，经 HKDF-SHA256 派生 AES-256-GCM 密钥加密下发。
// 只靠 node 自带的 crypto，零依赖。解密完（不论成败）临时私钥就丢掉，一对密钥只用一次。
// 这层加密挡得住局域网里的被动抓包，挡不住能改流量的中间人（HTTP 上没法验证服务端），见 README。

const crypto = require('node:crypto');

const ALG = 'x25519-hkdf-sha256-aes256gcm';
const INFO_PREFIX = 'bridge-mac-credential/v1/';
const X_LEN = 43;                       // 32 字节的 base64url
const B64U = /^[A-Za-z0-9_-]+$/;

const fromB64u = (s) => Buffer.from(String(s), 'base64url');

/**
 * 生成请求体和对应的解密函数。
 * keyPair 只给测试用（固定向量）：{ privateKey, publicKey }（KeyObject）。
 * 回 { body: { v:1, rev, pub }, open(resp) → { user, password, domain }（失败抛 Error，文字里不带任何密文或明文）, discard() }。
 */
function makeRequest({ rev, keyPair = null } = {}) {
  if (typeof rev !== 'string' || !rev) throw new Error('缺少 rev');
  let pair = keyPair || crypto.generateKeyPairSync('x25519');
  const pub = pair.publicKey.export({ format: 'jwk' }).x;
  const body = { v: 1, rev, pub };

  const discard = () => { pair = null; };

  function open(resp) {
    const mine = pair;
    discard();   // 不论成败，私钥只用这一次
    if (!mine) throw new Error('这次交换已经用过了');
    const bad = (why) => new Error('凭据响应不可用：' + why);
    if (!resp || typeof resp !== 'object') throw bad('不是对象');
    if (resp.alg !== ALG) throw bad('算法不认识');
    if (resp.rev !== rev) throw bad('rev 对不上');
    for (const k of ['pub', 'salt', 'iv', 'tag', 'data']) {
      if (typeof resp[k] !== 'string' || !resp[k] || !B64U.test(resp[k]) || resp[k].length > 4096) throw bad('字段 ' + k + ' 不合法');
    }
    if (resp.pub.length !== X_LEN) throw bad('公钥长度不对');
    const salt = fromB64u(resp.salt);
    const iv = fromB64u(resp.iv);
    const tag = fromB64u(resp.tag);
    if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16) throw bad('长度不对');
    let plain;
    let shared;
    try {
      const theirs = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: resp.pub }, format: 'jwk' });
      shared = crypto.diffieHellman({ privateKey: mine.privateKey, publicKey: theirs });
    } catch { throw bad('解密失败'); }
    // 对端给了小阶点时共享秘密是全零：这样派生出的密钥谁都能算，不能用（和服务端 nas-cred 的检查对称）
    if (!shared.some((x) => x !== 0)) throw bad('共享秘密不可用');
    try {
      const key = Buffer.from(crypto.hkdfSync('sha256', shared, salt, INFO_PREFIX + rev, 32));
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(Buffer.from(rev, 'utf8'));
      decipher.setAuthTag(tag);
      plain = Buffer.concat([decipher.update(fromB64u(resp.data)), decipher.final()]).toString('utf8');
    } catch { throw bad('解密失败'); }
    let obj;
    try { obj = JSON.parse(plain); } catch { throw bad('明文不是 JSON'); }
    if (!obj || typeof obj.user !== 'string' || !obj.user || typeof obj.password !== 'string' || !obj.password) throw bad('缺用户名或密码');
    return { user: obj.user, password: obj.password, domain: typeof obj.domain === 'string' ? obj.domain : '' };
  }

  return { body, open, discard };
}

module.exports = { makeRequest, ALG, INFO_PREFIX };
