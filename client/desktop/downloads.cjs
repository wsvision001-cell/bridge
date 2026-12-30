'use strict';
// 下载看护：页面与浏览器面板里的下载都经过这里——弹系统「另存为」，断了续传，挂住或续不上就取消，
// 删掉未完成的文件并通知。浏览器内核自己不做这些：连接断开后下载只停在 interrupted，界面没有任何表示，
// 用户选定的位置上却已经有一个打得开的残缺文件。
// preload 的 app.verifiedDownloads 告诉网页「壳会负责核对」，网页据此不再自己核对；两者必须一起存在。

const { randomUUID } = require('node:crypto');
const { existsSync } = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { t } = require('./i18n.cjs');

const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15_000, 15_000];   // 连续这么多次没有新进展就放弃
const OFFLINE_POLL_MS = 5000;
const STALL_TICK_MS = 15_000;
const STALL_TICKS = 8;            // 按拍数累计而不比较时刻：电脑睡眠唤醒后时刻会跳
const SILENT_TICKS = 2;
const COSTLY_BYTES = 64 * 1024 * 1024;   // 已收这么多就算从头下的代价大
const COSTLY_SILENT_TICKS = 4;
const RESTARTS_MAX = 3;
// 附在重下的地址后面，好在 will-download 里认出是哪一次；# 之后的部分不会发给服务端。
// 带随机数，免得网页拼出同样的地址，冒充重下的应答直接写盘。
const RESTART_MARK = '#bridge-restart-';
const REMOVE_RETRY_MS = 200;
const REMOVE_TRIES = 10;
const OFFLINE_NOTICE_TICKS = 2;   // 切换网络的一瞬间不打扰
const OFFLINE_TICKS = 120;        // 断网累计半小时仍无新进展就放弃，不把残件一直留在用户选的位置
const SHUTDOWN_LIMIT_MS = 2000;
const CLOCK_SLACK_MS = 50;        // 文件系统时间与 Date.now() 的精度差
const FINISHED_MAX = 100;
const NOTICE_MAX = 20;

const attempt = (fn, fallback) => { try { return fn(); } catch { return fallback; } };
const samePathKey = (file) => path.resolve(file).toLowerCase();

function isLoopback(url) {
  const host = attempt(() => new URL(url).hostname, '');
  return host === 'localhost' || host === '[::1]' || /^127\./.test(host);
}

// 响应体应有的字节数；说不准时回 null。经压缩传输的 Content-Length 是压缩后的长度，不能拿来比。
function expectedBodyBytes(headers) {
  const raw = headers.get('content-length');
  if (raw === null || !/^\d+$/.test(raw) || headers.get('content-encoding')) return null;
  return Number(raw);
}

const tagOf = (item) => String(attempt(() => item.getETag() || item.getLastModifiedTime(), '') || '');
const mimeOf = (item) => String(attempt(() => item.getMimeType(), '') || '');

// 重下的应答和断线前是不是同一个文件。登录过期、一次性链接失效时，同一地址会以 200 给出别的内容。
// 有校验信息就由它定（中间的代理会改强弱标记，不算换了）；原来有、现在没有，也不是同一份应答。
// 两次都没有的比总长，总长为 0 表示说不准。
function sameFile(before, item) {
  const mime = mimeOf(item);
  if (before.mime && mime && before.mime !== mime) return false;
  const strong = (tag) => tag.replace(/^W\//, '');
  if (before.tag) return strong(before.tag) === strong(tagOf(item));
  const total = Number(item.getTotalBytes()) || 0;
  return !before.expected || !total || before.expected === total;
}

function createDownloadGuard({
  takeName, rememberName, sanitizeName, downloadsDir, isOnline, notify, log,
  timers = globalThis,
  lstat = fsp.lstat,
  unlink = fsp.unlink,
  readdir = fsp.readdir,
}) {
  const active = new Set();
  let closing = false;
  const finished = new Map();     // 已完整落盘的位置 → 完成时刻
  const plans = new Map();        // 地址标记 → 等着应答的重下
  const wait = (ms) => new Promise((resolve) => { timers.setTimeout(resolve, ms); });

  const savePathOf = (entry) => attempt(() => entry.item.getSavePath(), '') || '';

  const release = (entry) => {
    entry.settled = true;
    timers.clearInterval(entry.ticker);
    timers.clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
  };

  // 文件不在时回 null；bigint 是因为 Windows 的文件编号超出双精度能表示的整数
  const statFile = async (file) => {
    try {
      const st = await lstat(file, { bigint: true });
      return { isFile: st.isFile(), id: `${st.dev}:${st.ino}:${st.birthtimeMs}`, size: Number(st.size), bornAt: Number(st.birthtimeMs) };
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  };

  // 保存位置上的文件是不是本次的半成品，要有正面证据才算：大小与内核报的已收字节数一致。
  // 只看「出现得比下载晚」不够：保存对话框开着期间别的程序也可能写下同名文件，那时内核写在「名称 (1)」里。
  // 必须在取消之前认：取消后已收字节数会归零。
  const ownFileId = async (entry, file, { own }) => {
    const sizes = [entry.peak, Number(attempt(() => entry.item.getReceivedBytes(), 0)) || 0];
    const st = file ? await statFile(file).catch(() => null) : null;
    if (!st?.isFile) return '';
    if (own) return st.id;
    return st.size > 0 && sizes.includes(st.size) && st.bornAt >= entry.startedAt - CLOCK_SLACK_MS ? st.id : '';
  };

  // 内核避让同名文件时写的「名称 (1).扩展名」
  const siblingsOf = async (file) => {
    const { dir, name, ext } = path.parse(file);
    const names = await readdir(dir).catch(() => []);
    return names
      .filter((other) => other.startsWith(`${name} (`) && other.endsWith(`)${ext}`)
        && /^\d{1,3}$/.test(other.slice(name.length + 2, other.length - ext.length - 1)))
      .map((other) => path.join(dir, other));
  };

  const belongsElsewhere = (entry, file) => {
    const key = samePathKey(file);
    return Number(finished.get(key)) >= entry.startedAt
      || [...active].some((other) => other !== entry && samePathKey(savePathOf(other) || '.') === key);
  };

  // 取消时内核会删掉自己的半成品，这里等它删完，没删成的（多半是被杀毒软件占着）补删认得出的那个。
  // 认不准的一律不删，只报位置。返回仍留着的文件：mine 表示确认是本次的半成品。
  const cleanUp = async (entry, file, { own, id }) => {
    if (!file) return [];
    let left = [];
    for (let i = 0; i < REMOVE_TRIES; i++) {
      if (i) await wait(REMOVE_RETRY_MS);
      left = [];
      for (const candidate of own ? [file] : [file, ...await siblingsOf(file)]) {
        let mine = false;
        try {
          const st = await statFile(candidate);
          if (!st?.isFile) continue;
          mine = candidate === file && st.id === id;
          if (!own && belongsElsewhere(entry, candidate)) continue;
          if (!mine && (own ? id : st.bornAt < entry.startedAt - CLOCK_SLACK_MS)) continue;
          if (mine) { await unlink(candidate); continue; }
        } catch (error) {
          if (error?.code === 'ENOENT') continue;
          log(`download: remove partial failed ${error?.code || error}`);
        }
        left.push({ path: candidate, mine });
      }
      if (!left.length) break;
    }
    return left;
  };

  const redownload = (entry) => {
    rememberName(entry.key, entry.name);
    try { entry.session.downloadURL(entry.url); } catch (error) { log(`download: retry failed ${error?.message || error}`); }
  };

  const report = (entry, file, left, { own = false } = {}) => {
    const name = file ? path.basename(file) : entry.name;
    const where = left.map((f) => f.path).join('\n');
    const body = left.length
      ? left.every((f) => f.mine)
        ? t('{name} 未能完整下载，未完成的文件无法自动删除，请手动删除：{path}', { name, path: where })
        : t('{name} 未能完整下载。以下文件可能不完整，请核对：{path}', { name, path: where })
      : entry.http
        // own：内核报完成之前已经换掉了同名的旧文件，事后认不出原来有没有，所以按条件说明
        ? own
          ? t('{name} 未能完整下载，已删除未完成的文件。如保存时替换了同名文件，原文件无法恢复。点击可重新下载。', { name })
          : t('{name} 未能完整下载，已删除未完成的文件。点击可重新下载。', { name })
        : t('{name} 未能完整下载，已删除未完成的文件。', { name });
    notify({ title: t('下载失败'), body, onClick: entry.http ? () => redownload(entry) : null });
  };

  // 取消并清掉未完成的文件，返回仍留着的
  const discard = async (entry, file, { own = false } = {}) => {
    release(entry);
    // 多半是在下载项自己的事件里决定的，内核不允许在事件回调里再改它的状态
    await wait(0);
    const id = await ownFileId(entry, file, { own });
    attempt(() => entry.item.cancel());
    const left = await cleanUp(entry, file, { own, id });
    active.delete(entry);
    return left;
  };

  const fail = async (entry, reason, { own = false } = {}) => {
    if (entry.settled) return;
    const file = savePathOf(entry);
    log(`download: failed (${reason}) received=${entry.peak}`);
    const left = await discard(entry, file, { own });
    if (!closing) report(entry, file, left, { own });
  };

  // 内核的缺陷：几个下载同时断线时，它替某一项发出的重连请求可能被另一项的收尾误取消。那一项从此停在
  // progressing，暂停、续传都不起作用，只能取消后从头再下。存回用户选定的位置，不再弹一次「另存为」。
  const restart = async (entry) => {
    const file = savePathOf(entry);
    log(`download: reconnect lost, restart ${entry.restarts + 1} received=${entry.peak}`);
    const left = await discard(entry, file);
    // 用户等不及，自己又往同一位置下了一次：由那一次负责
    if (closing || belongsElsewhere(entry, file)) return;
    if (left.length) { report(entry, file, left); return; }
    const plan = { entry, file, replacing: existsSync(file), waited: 0, expired: false, ticker: null };
    const expire = () => {
      timers.clearInterval(plan.ticker);
      plan.expired = true;
      report(entry, file, []);
    };
    const mark = `${RESTART_MARK}${randomUUID()}`;
    plans.set(mark, plan);
    // 服务端收下请求却不应答时不会有 will-download，要自己计时
    plan.ticker = timers.setInterval(() => { if (online(entry) && ++plan.waited >= STALL_TICKS) expire(); }, STALL_TICK_MS);
    try { entry.session.downloadURL(entry.key + mark); } catch (error) {
      log(`download: restart failed ${error?.message || error}`);
      expire();
    }
  };

  // 重下的应答到了，还能不能写回原来的位置。迟到的已经报过失败；等应答期间那里多出来的文件，用户没有答应替换；
  // 不弹对话框就写盘，内容也得还是用户当初要存的那个文件。
  const claim = (plan, item) => {
    timers.clearInterval(plan.ticker);
    if (plan.expired || closing || belongsElsewhere(plan.entry, plan.file)) return false;
    const same = sameFile(plan.entry, item);
    if (!same) log('download: restart answered with a different file');
    if (same && (plan.replacing || !existsSync(plan.file))) return true;
    report(plan.entry, plan.file, []);
    return false;
  };

  // 记下响应声明的总长，留到完成时核对：内核收完时先把总长改写成实收字节数，HTTP/2 上连接提前正常收尾
  // 也照样报完成，那一刻两个数恒等，看不出截断。总长为 0 表示说不准（分块传输、压缩传输、实收已超出声明）。
  const noteExpected = (entry, received) => {
    const total = Number(entry.item.getTotalBytes()) || 0;
    const tag = tagOf(entry.item);
    if (tag && tag !== entry.tag) {
      // 断线期间服务端上的文件换了、整份重来时，内核仍沿用旧文件的总长
      if (entry.tag) { entry.staleTotal = total; entry.expected = 0; }
      entry.tag = tag;
    }
    if (total === 0) entry.expected = 0;
    else if (total > received && total !== entry.staleTotal) entry.expected = total;
  };

  const noteProgress = (entry) => {
    const received = Number(entry.item.getReceivedBytes()) || 0;
    // 与历史最大值比：服务端没有校验头时每次恢复都从零开始，按「有字节进来」清零会一直重试下去
    if (received > entry.peak) { entry.peak = received; entry.retries = 0; entry.offline = 0; }
    noteExpected(entry, received);
    return received;
  };

  const online = (entry) => isLoopback(entry.url) || isOnline();

  const scheduleResume = (entry) => {
    if (entry.settled || entry.retryTimer) return;
    const offline = !online(entry);
    if (!offline && entry.retries >= RETRY_DELAYS_MS.length) { void fail(entry, 'retries exhausted'); return; }
    entry.retryTimer = timers.setTimeout(() => {
      entry.retryTimer = null;
      if (entry.settled || attempt(() => entry.item.getState(), '') !== 'interrupted') return;
      if (offline || !online(entry)) { scheduleResume(entry); return; }
      entry.retries++;
      try { entry.item.resume(); } catch (error) { void fail(entry, `resume: ${error?.message || error}`); }
    }, offline ? OFFLINE_POLL_MS : RETRY_DELAYS_MS[entry.retries]);
  };

  // 内核给不可续传的中断报 canResume() === false：它正在自己重试，或随后会报 done
  const onInterrupted = (entry) => { if (entry.item.canResume()) scheduleResume(entry); };

  const tick = (entry) => {
    if (entry.settled) return;
    const received = noteProgress(entry);
    const state = entry.item.getState();
    const total = Number(entry.item.getTotalBytes()) || 0;
    const moved = received !== entry.last;
    entry.last = received;
    if (state === 'interrupted') onInterrupted(entry);
    const waiting = !moved
      && savePathOf(entry)                          // 保存位置还没选好
      && !entry.item.isPaused()
      && !(total > 0 && received >= total);         // 已收齐，内核在做收尾
    const connected = online(entry);
    entry.idle = waiting && connected && state === 'progressing' ? entry.idle + 1 : 0;
    // 写过盘的下载每半秒报一次 updated，没有新字节时也报。一次都没有，要么是内核丢了重连（见 restart），要么是写盘卡住了：
    // 前者的速度已经清零，或者已收字节退了回去（要从头下的那种，速度还留着旧值），后者两样都停在原处。
    // 一个字节都没收到过的不算：响应头到了、正文还在准备时，内核本来就不报 updated。
    // 自己调过 resume() 还没有新进展的，多半是服务端应答慢，按停滞的时限等。
    // 分不出来的一种：内核自己发起的重连，服务端收下了却很久不回响应头，样子和丢了重连一模一样，会丢掉已收的部分从头下。
    // 已经收了很多的因此多等一会儿。
    const lost = entry.idle > 0 && !entry.alive && entry.peak > 0 && entry.retries === 0
      && (received < entry.peak || attempt(() => entry.item.getCurrentBytesPerSecond(), 1) === 0);
    entry.silent = lost ? entry.silent + 1 : 0;
    entry.alive = false;
    if (waiting && !connected) {
      entry.offline++;
      if (entry.offline === OFFLINE_NOTICE_TICKS) {
        notify({ title: t('网络已断开'), body: t('{name} 正在等待网络恢复，恢复后将自动继续下载。', { name: path.basename(savePathOf(entry)) }), onClick: null });
      }
    }
    if (entry.silent >= (entry.peak >= COSTLY_BYTES ? COSTLY_SILENT_TICKS : SILENT_TICKS) && entry.restarts < RESTARTS_MAX) void restart(entry);
    else if (entry.idle >= STALL_TICKS) void fail(entry, 'stalled');
    else if (entry.offline >= OFFLINE_TICKS) void fail(entry, 'offline');
  };

  const onDone = (entry, state) => {
    if (entry.settled) return;
    const received = noteProgress(entry);
    if (state === 'completed') {
      if (received < entry.expected) { void fail(entry, `size ${received}/${entry.expected}`, { own: true }); return; }
      const file = savePathOf(entry);
      if (file) {
        finished.set(samePathKey(file), Date.now());
        while (finished.size > FINISHED_MAX) finished.delete(finished.keys().next().value);
      }
    } else if (state === 'interrupted') {
      void fail(entry, 'interrupted');
      return;
    }
    release(entry);
    active.delete(entry);
  };

  const onWillDownload = (session, item, event) => {
    const address = attempt(() => String(item.getURLChain()[0] || item.getURL() || ''), '');
    const key = address.split('#')[0];
    const mark = address.slice(key.length);
    const plan = plans.get(mark);
    if (plan) {
      plans.delete(mark);
      if (!claim(plan, item)) { event.preventDefault(); return; }
    }
    const url = plan ? plan.entry.url : address;
    const name = plan ? plan.entry.name : takeName(key) || sanitizeName(attempt(() => item.getFilename(), '')) || 'download';
    if (plan) item.setSavePath(plan.file);
    else attempt(() => item.setSaveDialogOptions({ title: t('另存为'), defaultPath: path.join(downloadsDir(), name) }));
    const entry = {
      item, session, url, key, name,
      http: /^https?:/i.test(url),    // blob: / data: 的内容已经在本机，没有连接可续，也没有地址可重下
      startedAt: Date.now(), settled: false, peak: 0, last: 0, idle: 0, retries: 0, offline: 0,
      alive: false, silent: 0, restarts: plan ? plan.entry.restarts + 1 : 0,
      expected: 0, staleTotal: 0, tag: '', mime: mimeOf(item), retryTimer: null, ticker: null,
    };
    active.add(entry);
    if (entry.http) noteProgress(entry);
    item.on('done', (_e, state) => onDone(entry, state));
    if (!entry.http) return;
    item.on('updated', (_e, state) => {
      if (entry.settled) return;
      entry.alive = true;
      noteProgress(entry);
      if (state === 'interrupted') onInterrupted(entry);
    });
    entry.ticker = timers.setInterval(() => tick(entry), STALL_TICK_MS);
  };

  return {
    attach(session) { session.on('will-download', (event, item) => onWillDownload(session, item, event)); },
    busy: () => active.size > 0,
    // 程序退出：内核只清理还在传的，停在 interrupted 上的会把残件留在用户选的位置，所以一并取消。
    // 删除在内核的后台线程里做，要留出时间，但不能拖住退出。
    async shutdown() {
      closing = true;
      const removals = [...active].map(async (entry) => {
        const file = savePathOf(entry);
        release(entry);
        const id = await ownFileId(entry, file, { own: false });
        attempt(() => entry.item.cancel());
        await wait(REMOVE_RETRY_MS);
        await cleanUp(entry, file, { own: false, id });
        active.delete(entry);
      });
      await Promise.race([Promise.all(removals), wait(SHUTDOWN_LIMIT_MS)]);
    },
  };
}

// 失败必须让用户看得见：系统通知不可用或发不出去时改用消息框。
function createFailureNotifier({ Notification, showMessage, log }) {
  const live = new Set();         // 通知对象没人引用就会被回收，点击随之失效
  return ({ title, body, onClick }) => {
    if (!Notification.isSupported()) { showMessage({ title, body }); return; }
    const notice = new Notification({ title, body });
    live.add(notice);
    while (live.size > NOTICE_MAX) live.delete(live.values().next().value);
    notice.on('click', () => { live.delete(notice); onClick?.(); });
    notice.on('failed', (_e, error) => {
      live.delete(notice);
      log(`download: notification failed ${error}`);
      showMessage({ title, body });
    });
    notice.show();
  };
}

module.exports = { createDownloadGuard, createFailureNotifier, expectedBodyBytes };
