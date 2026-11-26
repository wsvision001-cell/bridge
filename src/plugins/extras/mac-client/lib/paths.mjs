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

const DRIVE_RE = /^([A-Za-z]):(?:[\\/]|$)/;
const UNC_RE = /^[\\/]{2}([^\\/?]+)[\\/]+([^\\/]+)(.*)$/s;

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

/**
 * 把一个绝对路径拆成 { kind, root, host?, share?, segs }；不是绝对路径（相对路径、空串、只有 \\nas 没有共享名）回 null。
 */
export function parsePath(input) {
  if (typeof input !== 'string') return null;
  let s = stripQuotes(input.trim()).normalize('NFC');
  if (!s || /[\0\r\n]/.test(s)) return null;
  // Windows 长路径前缀：\\?\D:\x、\\?\UNC\nas\share\x
  if (/^[\\/]{2}\?[\\/]UNC[\\/]/i.test(s)) s = '\\\\' + s.slice(8);
  else if (/^[\\/]{2}\?[\\/]/.test(s)) s = s.slice(4);
  let m = DRIVE_RE.exec(s);
  if (m) return { kind: 'drive', root: m[1].toUpperCase() + ':', segs: cleanSegs(s.slice(2).split(/[\\/]+/)) };
  m = UNC_RE.exec(s);
  if (m && m[1] !== '.' && m[1] !== '..') {
    return { kind: 'unc', host: m[1], share: m[2], segs: cleanSegs(m[3].split(/[\\/]+/)) };
  }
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
 * 管理员填的对照表 → 能用的规则。坏的跳过并写进 problems（设置页状态块里给管理员看），不让整张表作废。
 * 每条：{ server, mac, device?, note? }。device 留空 = 所有 Mac 设备；否则是设备 id 或设备名。
 */
export function normalizeRules(list) {
  const rules = [];
  const problems = [];
  const arr = Array.isArray(list) ? list : [];
  arr.forEach((raw, i) => {
    const n = i + 1;
    const server = parsePath(raw?.server);
    const mac = parsePath(raw?.mac);
    if (!server) { problems.push(`第 ${n} 条：服务端路径「${String(raw?.server ?? '').slice(0, 60)}」不是绝对路径`); return; }
    if (!mac || mac.kind !== 'posix') { problems.push(`第 ${n} 条：Mac 路径「${String(raw?.mac ?? '').slice(0, 60)}」要写成 / 开头的路径，如 /Volumes/share`); return; }
    if (!mac.segs.length) { problems.push(`第 ${n} 条：Mac 路径不能是根目录 /`); return; }
    if (server.kind === 'posix' && !server.segs.length) { problems.push(`第 ${n} 条：服务端路径不能是根目录 /`); return; }
    rules.push({ n, server, mac, device: String(raw?.device ?? '').trim(), note: String(raw?.note ?? '').trim() });
  });
  return { rules, problems };
}

/** 规则的一行人话：D:\work ↔ /Volumes/work */
export function describeRule(r) {
  return formatPath(r.server) + ' ↔ ' + formatPath(r.mac);
}

// 一条规则能不能用在某台设备上：没写设备的都能用；写了的要对上 id 或名字（名字不分大小写）。
export function ruleFitsDevice(rule, device) {
  if (!rule.device) return true;
  if (!device) return false;
  return rule.device === device.id || eqCi(rule.device, device.name || '');
}

function candidatesToMac(p, rules) {
  const out = [];
  for (const r of rules) {
    if (!sameRoot(r.server, p)) continue;
    const eq = r.server.kind === 'posix' ? eqCs : eqCi;
    if (!segPrefix(r.server.segs, p.segs, eq)) continue;
    const rest = p.segs.slice(r.server.segs.length);
    out.push({ rule: r, len: r.server.segs.length, result: formatPath({ kind: 'posix', segs: [...r.mac.segs, ...rest] }) });
  }
  return out;
}

function candidatesToServer(p, rules) {
  const out = [];
  for (const r of rules) {
    if (!segPrefix(r.mac.segs, p.segs, eqCi)) continue;
    const rest = p.segs.slice(r.mac.segs.length);
    out.push({ rule: r, len: r.mac.segs.length, result: formatPath({ ...r.server, segs: [...r.server.segs, ...rest] }) });
  }
  return out;
}

// 最长前缀优先；一样长时写了设备的规则优先（更具体），再按表里的先后。
function rank(cands) {
  return cands.sort((a, b) => (b.len - a.len) || ((b.rule.device ? 1 : 0) - (a.rule.device ? 1 : 0)) || (a.rule.n - b.rule.n));
}

const ruleOut = (r) => ({ server: formatPath(r.server), mac: formatPath(r.mac), device: r.device || '', ...(r.note ? { note: r.note } : {}), n: r.n });

/**
 * 换算一个路径。to：'mac'（服务端 → Mac）/ 'server'（Mac → 服务端）/ 'auto'（按路径的样子猜：盘符、UNC 去 Mac；/ 开头回服务端，
 * 回不去再试服务端一侧写成 / 的规则）。rules 应当已按设备筛过（见 ruleFitsDevice）。
 *
 * → { ok: true, to, input, result, rule, others? }：others = 同样长、但对着别的设备换出不同结果的候选（没指定设备时会有）
 * → { ok: false, reason: 'invalid' | 'no-match', message }
 */
export function translatePath(input, rules, { to = 'auto' } = {}) {
  const p = parsePath(input);
  if (!p) return { ok: false, reason: 'invalid', message: '不是绝对路径（要写成 D:\\…、\\\\主机\\共享\\… 或 /… 的形式）' };
  const list = Array.isArray(rules) ? rules : [];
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
  rank(cands);
  const best = cands[0];
  const others = cands.slice(1).filter((c) => c.len === best.len && c.result !== best.result).map((c) => ({ result: c.result, rule: ruleOut(c.rule) }));
  return { ok: true, to: dir, input: formatPath(p), result: best.result, rule: ruleOut(best.rule), ...(others.length ? { others } : {}) };
}
