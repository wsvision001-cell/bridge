// 服务端路径 ↔ Mac 上挂载路径的换算。纯函数，不碰文件系统，也不看这台机器是什么系统——
// 服务端在 Windows 上跑、测试可能在任何系统上跑，结果都得一样。
//
// 认三种绝对路径：
//   drive  D:\work\proj、D:/work/proj（盘符不分大小写）
//   unc    \\nas\share\proj、//nas/share/proj（主机名、共享名、各段都不分大小写——SMB 本来就不分）
//   posix  /Volumes/share/proj（Mac 一侧；服务端若是 Linux，服务端一侧也可能是它）
// 比较时 Windows 一侧不分大小写；Mac 一侧也不分（macOS 默认卷不分大小写，挂上来的 SMB 共享更不分）；
// 只有服务端一侧写成 posix 的规则（Linux 服务端）才区分大小写。结果里前缀用规则里的写法，剩下的部分原样保留。
// 文件名里的中文、空格照搬；统一成 NFC，免得 Mac 文件系统给的分解形式（NFD）比不上。
//
// 换算结果会被 agent 拿去直接读写文件，所以「剩下的部分」必须在目标系统的语义下也只是普通的文件名：
// POSIX 路径只按 / 切段，/Volumes/x/..\..\secret 里的「..\..\secret」在 Mac 上是一个文件名，照搬进 Windows 路径却是往上退三层。
// 因此每一段都按目标系统的规矩查一遍（见 winSegOk / posixSegOk），换出来以后再按目标系统的语义规范化一次，
// 确认仍落在规则的前缀之内（见 within），两道都过才算数。

import path from 'node:path';

const DRIVE_RE = /^([A-Za-z]):(?:[\\/]|$)/;
const UNC_RE = /^[\\/]{2}([^\\/?]+)[\\/]+([^\\/]+)(.*)$/s;

// Windows 文件名里不许有的字符（含 : ——否则就是备用数据流或盘符）、控制字符
const WIN_BAD_CHARS = /[\\/:*?"<>|\0-\x1f]/;
// 设备名：带不带扩展名（nul.txt）、末尾空格都会被 Windows 当成设备
const WIN_DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/i;

/**
 * 一段能不能原样放进 Windows 路径：不是 . / ..，没有分隔符和 : 等非法字符，不以点或空格结尾
 * （Windows 会把末尾的点和空格吃掉，「.. 」「...」就成了往上退），不是设备名。
 */
export function winSegOk(seg) {
  if (typeof seg !== 'string' || !seg || seg === '.' || seg === '..') return false;
  if (WIN_BAD_CHARS.test(seg)) return false;
  if (/[. ]$/.test(seg)) return false;
  if (WIN_DEVICE.test(seg.split('.')[0].trimEnd())) return false;
  return true;
}

/** 一段能不能原样放进 POSIX 路径：不是 . / ..，没有 / 和 NUL。 */
export function posixSegOk(seg) {
  return typeof seg === 'string' && !!seg && seg !== '.' && seg !== '..' && !/[/\0]/.test(seg);
}

function stripQuotes(s) {
  if (s.length >= 2 && ((s[0] === '"' && s.at(-1) === '"') || (s[0] === "'" && s.at(-1) === "'"))) return s.slice(1, -1).trim();
  return s;
}

// 去掉空段与「.」，「..」往回退一段但退不出根——不然 D:\share\..\别处 会借着前缀匹配到 share 的规则上。
function cleanSegs(parts) {
  const out = [];
  for (const p of parts) {
    if (!p || p === '.') continue;
    if (p === '..') { out.pop(); continue; }
    out.push(p);
  }
  return out;
}

// Windows 一侧的各段：. / .. 照 Windows 的意思折叠；别的段要是 Windows 上根本不可能存在的名字（「.. 」、a:b、nul），整条路径不收。
// literal = 来自 \\?\ 前缀：那种写法 Windows 不折叠 . / ..，有就不收，免得我们折叠了、文件系统没折叠，两边说的不是同一个位置。
function winSegs(rest, literal) {
  const parts = rest.split(/[\\/]+/);
  for (const p of parts) {
    if (!p) continue;
    if (p === '.' || p === '..') { if (literal) return null; continue; }
    if (!winSegOk(p)) return null;
  }
  return cleanSegs(parts);
}

const hostOk = (h) => !!h && h !== '.' && h !== '..' && !/[:*?"<>|\0-\x1f]/.test(h);

/**
 * 把一个绝对路径拆成 { kind, root, host?, share?, segs }；不是绝对路径（相对路径、空串、只有 \\nas 没有共享名）或
 * 含 Windows 上不可能存在的段时回 null。
 *
 * opts.slashes：'unc'（缺省）= 两个正斜杠开头（//nas/share）当 UNC；'posix' = 当 POSIX 路径（多余的斜杠折叠掉）。
 * 只影响恰好以 // 开头、后面跟着普通字符的写法；\\ 开头、\\?\ 前缀、/// 开头的都不受影响。
 */
export function parsePath(input, opts = {}) {
  if (typeof input !== 'string') return null;
  let s = stripQuotes(input.trim()).normalize('NFC');
  if (!s || /[\0\r\n]/.test(s)) return null;
  if (opts.slashes === 'posix' && /^\/\/[^\\/?]/.test(s)) return { kind: 'posix', segs: cleanSegs(s.split('/')) };
  // Windows 长路径前缀：只认 \\?\D:\x、\\?\UNC\nas\share\x；\\?\ 后面跟别的（卷 GUID、设备）不认
  let literal = false;
  if (/^[\\/]{2}\?[\\/]/.test(s)) {
    literal = true;
    if (/^[\\/]{2}\?[\\/]UNC[\\/]/i.test(s)) s = '\\\\' + s.slice(8);
    else if (DRIVE_RE.test(s.slice(4))) s = s.slice(4);
    else return null;
  }
  let m = DRIVE_RE.exec(s);
  if (m) {
    const segs = winSegs(s.slice(2), literal);
    return segs ? { kind: 'drive', root: m[1].toUpperCase() + ':', segs } : null;
  }
  m = UNC_RE.exec(s);
  if (m && m[1] !== '.' && m[1] !== '..') {
    if (!hostOk(m[1]) || !winSegOk(m[2])) return null;
    const segs = winSegs(m[3], literal);
    return segs ? { kind: 'unc', host: m[1], share: m[2], segs } : null;
  }
  if (literal) return null;
  if (s[0] === '/') return { kind: 'posix', segs: cleanSegs(s.split('/')) };
  return null;
}

/** parsePath 的反向：拼回字符串。drive / unc 用反斜杠，posix 用正斜杠；末尾不带分隔符（根除外）。 */
export function formatPath(p) {
  if (!p) return '';
  if (p.kind === 'drive') return p.root + '\\' + p.segs.join('\\');
  if (p.kind === 'unc') return '\\\\' + p.host + '\\' + p.share + (p.segs.length ? '\\' + p.segs.join('\\') : '');
  return '/' + p.segs.join('/');
}

const fold = (s) => String(s).toLowerCase();
const eqCi = (a, b) => fold(a) === fold(b);
const eqCs = (a, b) => a === b;

function sameRoot(a, b) {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'drive') return a.root === b.root;
  if (a.kind === 'unc') return eqCi(a.host, b.host) && eqCi(a.share, b.share);
  return true;
}

// prefix 的各段是不是 path 开头那几段（整段比，D:\share 不会配上 D:\share2）
function segPrefix(prefix, segs, eq) {
  if (prefix.length > segs.length) return false;
  for (let i = 0; i < prefix.length; i++) if (!eq(prefix[i], segs[i])) return false;
  return true;
}

/**
 * p 是不是 prefix 本身或在它下面（都是 parsePath 的结果）：同一个根、前缀按整段比较（users\alice 不会配上 users\alice2）。
 * Windows 一侧不分大小写，只有 posix 一侧区分。成员围栏（member-rule.mjs）用它。
 */
export function isWithinParsed(prefix, p) {
  if (!prefix || !p || !sameRoot(prefix, p)) return false;
  return segPrefix(prefix.segs, p.segs, prefix.kind === 'posix' ? eqCs : eqCi);
}

/**
 * 纵深防御：result 按目标系统的语义（Node 的 path.win32 / path.posix，与本文件的解析无关）规范化以后，
 * 是不是仍等于 prefix 或在它下面。Windows 不分大小写。
 */
export function within(prefix, result, kind) {
  const win = kind !== 'posix';
  const f = win ? path.win32 : path.posix;
  const sep = win ? '\\' : '/';
  const norm = (s) => {
    let n = f.normalize(s);
    if (win) n = n.toLowerCase();
    while (n.length > 1 && n.endsWith(sep) && !/^[a-z]:\\$/.test(n)) n = n.slice(0, -1);
    return n;
  };
  const p = norm(prefix);
  const n = norm(result);
  return n === p || n.startsWith(p.endsWith(sep) ? p : p + sep);
}

/**
 * 管理员填的对照表 → 能用的规则。坏的跳过并写进 problems（设置页状态块里给管理员看），不让整张表作废。
 * 每条：{ server, mac, device?, note? }。device 留空 = 所有 Mac 设备；否则是设备 id 或设备名（名字只对服务器主机本人的设备算，见 ruleFitsDevice）。
 */
export function normalizeRules(list) {
  const rules = [];
  const problems = [];
  const arr = Array.isArray(list) ? list : [];
  arr.forEach((raw, i) => {
    const n = i + 1;
    const server = parsePath(raw?.server);
    // Mac 一侧只可能是 POSIX 路径：//Volumes/x 也按 POSIX 认
    const mac = parsePath(raw?.mac, { slashes: 'posix' });
    if (!server) { problems.push(`第 ${n} 条：服务端路径「${String(raw?.server ?? '').slice(0, 60)}」不是绝对路径`); return; }
    if (!mac || mac.kind !== 'posix') { problems.push(`第 ${n} 条：Mac 路径「${String(raw?.mac ?? '').slice(0, 60)}」要写成 / 开头的路径，如 /Volumes/share`); return; }
    if (!mac.segs.length) { problems.push(`第 ${n} 条：Mac 路径不能是根目录 /`); return; }
    if (server.kind === 'posix' && !server.segs.length) { problems.push(`第 ${n} 条：服务端路径不能是根目录 /`); return; }
    rules.push({ n, server, mac, device: String(raw?.device ?? '').trim(), note: String(raw?.note ?? '').trim(), mount: raw?.mount !== false });
  });
  return { rules, problems };
}

/** 规则的一行人话：D:\work ↔ /Volumes/work */
export function describeRule(r) {
  return formatPath(r.server) + ' ↔ ' + formatPath(r.mac);
}

/**
 * 一条规则能不能用在某台设备上：没写设备的都能用；写了的要对上设备 id。
 * byName：也按设备名（不分大小写）认。设备名是设备属主随手改的、不同账号之间还能重名，
 * 所以只有服务器主机本人的会话（自己的设备、自己写的表）才这样认；成员的会话只认不可变的设备 id——
 * 不然成员把自己的 Mac 改成同名，就能看到写给主机那台的规则（连同主机私有的服务端路径）。
 */
export function ruleFitsDevice(rule, device, { byName = false } = {}) {
  if (!rule.device) return true;
  if (!device) return false;
  if (rule.device === device.id) return true;
  return !!byName && eqCi(rule.device, device.name || '');
}

// 候选只按前缀挑；结果另算（build），段不合规矩的那条整条作废
function candidatesToMac(p, rules) {
  const out = [];
  for (const r of rules) {
    if (!sameRoot(r.server, p)) continue;
    const eq = r.server.kind === 'posix' ? eqCs : eqCi;
    if (!segPrefix(r.server.segs, p.segs, eq)) continue;
    out.push({ rule: r, len: r.server.segs.length, rest: p.segs.slice(r.server.segs.length), target: r.mac });
  }
  return out;
}

function candidatesToServer(p, rules) {
  const out = [];
  for (const r of rules) {
    if (!segPrefix(r.mac.segs, p.segs, eqCi)) continue;
    out.push({ rule: r, len: r.mac.segs.length, rest: p.segs.slice(r.mac.segs.length), target: r.server });
  }
  return out;
}

// 目标前缀 + 剩下的段 → 结果字符串；有一段放不进目标系统、或换出来跑到了前缀外面，回 null
function build(target, rest) {
  const segOk = target.kind === 'posix' ? posixSegOk : winSegOk;
  if (!rest.every(segOk)) return null;
  const want = { ...target, segs: [...target.segs, ...rest] };
  const result = formatPath(want);
  // 按目标系统重新解析一遍：必须还是同一个根、一段不多一段不少
  const back = parsePath(result);
  if (!back || !sameRoot(back, target) || back.segs.length !== want.segs.length) return null;
  if (!within(formatPath(target), result, target.kind)) return null;
  return result;
}

// 最长前缀优先；一样长时写了设备的规则优先（更具体），再按表里的先后。
function rank(cands) {
  return cands.sort((a, b) => (b.len - a.len) || ((b.rule.device ? 1 : 0) - (a.rule.device ? 1 : 0)) || (a.rule.n - b.rule.n));
}

const ruleOut = (r) => ({ server: formatPath(r.server), mac: formatPath(r.mac), device: r.device || '', ...(r.note ? { note: r.note } : {}), n: r.n });

const INVALID = '不是绝对路径（要写成 D:\\…、\\\\主机\\共享\\… 或 /… 的形式）';
const DENIED = '这个位置属于系统或其他成员，不换算';
const UNSAFE = '路径里有目标系统上不能原样用的段（如 ..\\、a:b、结尾的点或空格、设备名），不换算';

/**
 * 换算一个路径。to：'mac'（服务端 → Mac）/ 'server'（Mac → 服务端）/ 'auto'（按路径的样子猜）。
 * rules 应当已按设备筛过（见 ruleFitsDevice）。
 *
 * auto 的判断：
 *   · 盘符、\\ 开头、\\?\ 前缀：服务端路径，去 Mac；
 *   · / 开头（含 ///…）：先当 Mac 路径回服务端，回不去再试服务端一侧写成 / 的规则（Linux 服务端）；
 *   · 恰好 // 开头（//x/y/…）有两种读法：shell 拼路径常拼出 //Volumes/share/a（POSIX 上就是 /Volumes/share/a），
 *     它也可能是正斜杠写的 UNC。按 POSIX 折叠斜杠后能配上某条规则的 Mac 前缀，就当 Mac 路径；否则当 UNC。
 *     to = 'server' 时直接当 Mac 路径（UNC 不可能是 Mac 路径）；to = 'mac' 时当 UNC。
 *
 * → { ok: true, to, input, result, rule, others? }：others = 同样长、但对着别的设备换出不同结果的候选（没指定设备时会有）
 * → { ok: false, reason: 'invalid' | 'no-match' | 'denied', message }
 *
 * fence：成员围栏（member-rule.fenceFor 的结果，带 denies(服务端路径对象) → boolean）。只在成员会话里给：
 * 每个候选按它「算出来的服务端路径」查一遍，落在 _system、别人的目录、自己的 .bridge 里的候选丢掉，全丢光回 denied。
 * 不给（主机会话）就和以前一模一样。
 */
export function translatePath(input, rules, { to = 'auto', fence = null } = {}) {
  const list = Array.isArray(rules) ? rules : [];
  let p = parsePath(input);
  const asPosix = parsePath(input, { slashes: 'posix' });
  if (asPosix?.kind === 'posix' && p?.kind !== 'posix'
    && (to === 'server' || (to === 'auto' && candidatesToServer(asPosix, list).length))) p = asPosix;
  if (!p) return { ok: false, reason: 'invalid', message: INVALID };
  let dir = to;
  let cands = [];
  if (dir === 'auto') {
    if (p.kind !== 'posix') dir = 'mac';
    else {
      cands = candidatesToServer(p, list);
      dir = cands.length ? 'server' : 'mac';
    }
  }
  if (!cands.length) {
    if (dir === 'mac') cands = candidatesToMac(p, list);
    else if (dir === 'server') cands = p.kind === 'posix' ? candidatesToServer(p, list) : [];
  }
  if (!cands.length) {
    return {
      ok: false, reason: 'no-match',
      message: dir === 'server'
        ? '对照表里没有这个 Mac 路径对应的服务端路径'
        : '对照表里没有这个服务端路径对应的 Mac 路径（这个位置可能没共享给 Mac）',
    };
  }
  if (fence && typeof fence.denies === 'function') {
    const serverSide = (c) => (dir === 'mac' ? p : { ...c.target, segs: [...c.target.segs, ...c.rest] });
    const kept = cands.filter((c) => !fence.denies(serverSide(c)));
    if (!kept.length) return { ok: false, reason: 'denied', message: DENIED };
    cands = kept;
  }
  rank(cands);
  const best = cands[0];
  const result = build(best.target, best.rest);
  if (!result) return { ok: false, reason: 'invalid', message: UNSAFE };
  const others = [];
  for (const c of cands.slice(1)) {
    if (c.len !== best.len) continue;
    const r = build(c.target, c.rest);
    if (r && r !== result) others.push({ result: r, rule: ruleOut(c.rule) });
  }
  return { ok: true, to: dir, input: formatPath(p), result, rule: ruleOut(best.rule), ...(others.length ? { others } : {}) };
}
