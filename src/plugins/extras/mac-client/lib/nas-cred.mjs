// 成员统一 NAS 凭据：服务端保存、加密下发、限频、下发记录。
//
// 存哪：不放插件配置（secret 字段在磁盘上是明文写进 plugins.json 的，ctx.store 也是明文 store.json），
// 用核心的 readSecrets / writeSecrets(dir, map)（src/extension-secrets.mjs）：AES-256-GCM，数据密钥用 DPAPI 包一层。
// 核心的这两个函数拿不到时拒绝保存，绝不退回明文。非密码的元信息（用户名、域、rev、更新时间）放 ctx.store，页面要显示。
//
// 下发：客户端每次现生成一对 X25519 临时密钥，服务端也现生成一对，ECDH 得共享秘密，HKDF-SHA256 派生 AES-256-GCM 密钥加密。
// 挡得住局域网里的被动抓包，挡不住能改流量的中间人（HTTP 上客户端没法验证服务端）。
//
// 密码不出现在：日志、错误文字、info()、元信息。这个文件里所有 throw 的文字都不带用户给的值。

import crypto from 'node:crypto';

export const ALG = 'x25519-hkdf-sha256-aes256gcm';
const INFO_PREFIX = 'bridge-mac-credential/v1/';
const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SHARED_KEY = 'shared';   // 以后「每人一个 NAS 账号」时在同一张表里加 perMember，契约不用改
const HOUR = 3600_000;
const PUB_RE = /^[A-Za-z0-9_-]{43}$/;

const b64 = (buf) => Buffer.from(buf).toString('base64url');
const unb64 = (s) => Buffer.from(String(s), 'base64url');

/** 32 字节原始私钥 → KeyObject（测试固定向量用）。 */
export function rawPrivateKey(raw) {
  return crypto.createPrivateKey({ key: Buffer.concat([PKCS8_X25519, Buffer.from(raw)]), format: 'der', type: 'pkcs8' });
}
/** 32 字节原始私钥 → 公钥的 JWK x（43 个 base64url 字符）。 */
export function rawPublicX(raw) {
  return crypto.createPublicKey(rawPrivateKey(raw)).export({ format: 'jwk' }).x;
}
const publicFromX = (x) => crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x }, format: 'jwk' });

function deriveKey(shared, salt, rev) {
  if (!shared.some((b) => b !== 0)) throw new Error('公钥不合法（共享秘密为空）');
  return Buffer.from(crypto.hkdfSync('sha256', shared, salt, INFO_PREFIX + rev, 32));
}

/** 单测与客户端对照用的解密实现：body 是 seal() 的结果，clientPrivate 是客户端那一对里的私钥（KeyObject）。 */
export function openSealed({ body, clientPrivate }) {
  const shared = crypto.diffieHellman({ privateKey: clientPrivate, publicKey: publicFromX(body.pub) });
  const key = deriveKey(shared, unb64(body.salt), body.rev);
  const d = crypto.createDecipheriv('aes-256-gcm', key, unb64(body.iv));
  d.setAAD(Buffer.from(body.rev));
  d.setAuthTag(unb64(body.tag));
  return JSON.parse(Buffer.concat([d.update(unb64(body.data)), d.final()]).toString('utf8'));
}

/** 动态取核心的 secrets 模块；拿不到回 null（调用方据此禁止保存）。importer 可注入。 */
export async function loadSecrets(importer = (s) => import(s)) {
  try {
    const m = await importer('@bridge/core/extension-secrets.mjs');
    return typeof m.readSecrets === 'function' && typeof m.writeSecrets === 'function' ? { readSecrets: m.readSecrets, writeSecrets: m.writeSecrets } : null;
  } catch { return null; }
}

const hasCtl = (s) => /[\0-\x1f\x7f]/.test(s);

function validate({ user, password, domain }) {
  const u = typeof user === 'string' ? user.trim() : '';
  const pw = typeof password === 'string' ? password : '';
  const d = typeof domain === 'string' ? domain.trim() : '';
  if (!u) throw new Error('用户名不能为空');
  if ([...u].length > 64 || hasCtl(u)) throw new Error('用户名最长 64 个字符，不能有换行等不可见字符');
  if (!pw) throw new Error('密码不能为空');
  if ([...pw].length > 256 || hasCtl(pw)) throw new Error('密码最长 256 个字符，不能有换行等不可见字符');
  if ([...d].length > 64 || hasCtl(d)) throw new Error('域最长 64 个字符，不能有换行等不可见字符');
  return { user: u, password: pw, domain: d };
}

/**
 * dir：加密存储目录；secrets：{ readSecrets, writeSecrets } | null；meta：键值存储（ctx.store）；random(n)、now 可注入。
 */
export function createCredStore({ dir, secrets: secretsArg, meta, now = Date.now, random = (n) => crypto.randomBytes(n) }) {
  // secrets 可以是函数：核心的 secrets 模块是动态 import 的，插件启动时可能还没加载完
  const getSecrets = () => (typeof secretsArg === 'function' ? secretsArg() : secretsArg) || null;
  const readMeta = () => { const m = meta.get('cred', null); return m && typeof m === 'object' && typeof m.rev === 'string' ? m : null; };

  function info() {
    const m = readMeta();
    const avail = !!getSecrets();
    if (!m) return { available: avail, set: false };
    return { available: avail, set: true, user: m.user, domain: m.domain || '', rev: m.rev, updatedAt: m.updatedAt };
  }

  function set(input) {
    const secrets = getSecrets();
    if (!secrets) throw new Error('这台 bridge 不支持加密保存凭据（核心的加密存储不可用），不会明文保存');
    const v = validate(input && typeof input === 'object' ? input : {});
    const rev = b64(random(16));
    const updatedAt = now();
    try { secrets.writeSecrets(dir, { [SHARED_KEY]: { user: v.user, password: v.password, domain: v.domain } }); }
    catch { throw new Error('加密保存失败（数据密钥读写出错），凭据没有保存'); }
    meta.set('cred', { user: v.user, domain: v.domain, rev, updatedAt });
    return info();
  }

  function clear() {
    const secrets = getSecrets();
    if (secrets) {
      try { secrets.writeSecrets(dir, {}); } catch { throw new Error('清除加密存储失败，请手工删除插件数据目录下的 nas-cred 文件夹'); }
    }
    meta.delete('cred');
  }

  /** → { user, password, domain, rev } | null。只在 seal 里调，不缓存。 */
  function reveal() {
    const m = readMeta();
    const secrets = getSecrets();
    if (!m || !secrets) return null;
    let rec;
    try { rec = secrets.readSecrets(dir)?.[SHARED_KEY]; } catch { throw new Error('读不出加密保存的凭据（数据密钥对不上？），请重新填写一次'); }
    if (!rec || typeof rec.password !== 'string') return null;
    return { user: rec.user, password: rec.password, domain: rec.domain || '', rev: m.rev };
  }

  /**
   * 加密。→ { v, rev, alg, pub, salt, iv, tag, data }。opts 只给单测固定向量用：serverPrivateRaw / salt / iv。
   */
  function seal({ clientPub, rev }, opts = {}) {
    const c = reveal();
    if (!c) throw new Error('还没设置 NAS 凭据');
    if (rev !== c.rev) throw new Error('rev 对不上当前凭据');
    if (typeof clientPub !== 'string' || !PUB_RE.test(clientPub) || unb64(clientPub).length !== 32) throw new Error('客户端公钥格式不对');
    let clientKey;
    try { clientKey = publicFromX(clientPub); } catch { throw new Error('客户端公钥格式不对'); }
    const serverPriv = opts.serverPrivateRaw ? rawPrivateKey(opts.serverPrivateRaw) : crypto.generateKeyPairSync('x25519').privateKey;
    const serverPub = crypto.createPublicKey(serverPriv).export({ format: 'jwk' }).x;
    let shared;
    try { shared = crypto.diffieHellman({ privateKey: serverPriv, publicKey: clientKey }); } catch { throw new Error('客户端公钥不合法'); }
    const salt = opts.salt ? Buffer.from(opts.salt) : random(16);
    const iv = opts.iv ? Buffer.from(opts.iv) : random(12);
    const key = deriveKey(shared, salt, c.rev);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(c.rev));
    const data = Buffer.concat([cipher.update(JSON.stringify({ user: c.user, password: c.password, domain: c.domain }), 'utf8'), cipher.final()]);
    return { v: 1, rev: c.rev, alg: ALG, pub: serverPub, salt: b64(salt), iv: b64(iv), tag: b64(cipher.getAuthTag()), data: b64(data) };
  }

  return { available: () => !!getSecrets(), info, set, clear, reveal, seal };
}

/**
 * 下发限频：每台设备每小时 6 次、每个账号 10 次、全局 60 次。
 * take(deviceId, accountId) → 0 = 放行并记一笔；> 0 = 要等这么多秒。被拒的尝试不占名额。
 */
export function createRateLimiter({ now = Date.now, perDevice = 6, perAccount = 10, global = 60, maxKeys = 500 } = {}) {
  const dev = new Map();
  const acc = new Map();
  let all = [];
  const prune = (list, t) => list.filter((x) => t - x < HOUR);
  const wait = (list, t) => Math.max(1, Math.ceil((list[0] + HOUR - t) / 1000));
  const fresh = (map, key, t) => { const l = prune(map.get(key) || [], t); map.delete(key); map.set(key, l); while (map.size > maxKeys) map.delete(map.keys().next().value); return l; };
  return {
    take(deviceId, accountId) {
      const t = now();
      all = prune(all, t);
      const d = fresh(dev, String(deviceId), t);
      const a = fresh(acc, String(accountId), t);
      if (d.length >= perDevice) return wait(d, t);
      if (a.length >= perAccount) return wait(a, t);
      if (all.length >= global) return wait(all, t);
      d.push(t); a.push(t); all.push(t);
      return 0;
    },
  };
}

/** 下发记录：只记设备、账号、rev、时间，不带任何秘密；最多 max 条，放 ctx.store。 */
export function createDeliveryLog({ store, max = 200 }) {
  const read = () => { const l = store.get('credDeliveries', []); return Array.isArray(l) ? l : []; };
  return {
    add({ deviceId, accountId, rev, at }) {
      const l = read();
      l.push({ deviceId: String(deviceId), accountId: String(accountId), rev: String(rev), at: Number(at) || Date.now() });
      store.set('credDeliveries', l.slice(-max));
    },
    list: () => read(),
    lastFor(accountId) { const l = read().filter((x) => x.accountId === accountId); return l.length ? l[l.length - 1] : null; },
    countFor(accountId) { return read().filter((x) => x.accountId === accountId).length; },
  };
}
