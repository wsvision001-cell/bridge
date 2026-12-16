// Web Bridge —— 后台 service worker（MV3）
//
// 拨本机 bridge 桌面客户端开的回环端口 ws://127.0.0.1:<PORTS>/web-bridge，把客户端转来的 CDP 命令经 chrome.debugger
// 交给标签页，事件原样回传。客户端那边把这条链路当成一个 Chromium 调试端点用（bridge 源码 src/runtime/web-bridge.mjs
// 与 cdp.mjs 的 attachWebBridge）。bridge 里的 Claude / Codex / dimensio 全都经这一条链路操作你的浏览器。
//
// 会话能碰哪些标签：
//   · 它自己开的：进以会话命名的标签组（「Claude · 会话标题」）；你把标签拖进某个会话的组 = 交给那个会话；
//   · 你已经打开着的：会话原地接手（st.grants 记一笔，标签不挪、不进组）。弹窗里的范围开关决定它看不看得到这些标签：
//     「全部打开的」（默认）/「只有我分享的」；
//   · 「Web Bridge」组 = 你分享给所有会话的标签（范围设成「只有我分享的」时，这是交出标签的唯一办法）。
//   别的会话的组、浏览器自己的页面、无痕窗口，一概碰不到。
// 一个标签同一时刻只让一个会话附着（租约）：别的会话来抢会被拒，并告诉它是谁在用。
// 标签组不会越堆越多：会话闲置 FOLD_MS 把组折叠起来，闲置 DISSOLVE_MS 或客户端报来「这个会话没了」就收掉
// （agent 开的标签关掉，你拖进去的只移出组）。组的登记存 storage.local，浏览器重启、扩展重载后按标题认回来。
// 状态显示：组标题与颜色（操作中变红）、页面上的氛围灯 + 指针 + 停止按钮（overlay.js）、工具栏徽标与弹窗。

const PORTS = [47821, 47822, 47823]; // 同 src/runtime/web-bridge.mjs WEB_BRIDGE_PORTS
const LINK_PATH = "/web-bridge";
const SHARED_TITLE = "Web Bridge";
const VERSION = chrome.runtime.getManifest().version;
const AGENT_COLOR = { claude: "blue", codex: "green", dimensio: "purple", agy: "yellow" };
const FOLD_MS = 30 * 60_000; // 会话这么久没动过它的组：折叠
const DISSOLVE_MS = 24 * 60 * 60_000; // 这么久没动过：收掉
const OPEN_LIMIT = 60; // 「打开着的标签」一次最多报给会话这么多（按最近用过的排）
const STATUS_TAIL = / · (操作中|未连接|已暂停)$/;

const st = {
  ws: null,
  linked: false, // 收到客户端的 hello 才算
  enabled: true,
  port: 0,
  client: "",
  lastError: "",
  retry: 0,
  retryTimer: 0,
  connecting: false,
  id: "", // 这个浏览器配置的实例 id（首次启动生成，存 storage.local）
  name: "", // 用户起的名字
  email: "",
  sharedGroup: -1,
  scope: "all", // 会话能接手哪些标签："all" = 全部打开的；"shared" = 只有会话自己组里的和「Web Bridge」组里的
  groups: new Map(), // 组 id → { owner, by, agent, title, used, folded?, legacy? }
  grants: new Map(), // 标签 id → { owner, used }：会话原地接手的、用户自己打开的标签
  created: new Set(), // agent 自己开的标签（只有这些 close 时会被关掉）
  holders: new Map(), // 标签 id → 附着着它的频道
  chans: new Map(), // 频道 → { type: "b" | "p", owner, tab? }
  discover: new Set(), // 开着 Target 发现的 browser 频道
  owners: new Map(), // 会话 → { by, agent, title }
  acting: new Set(), // 正在操作的会话
  tabGroup: new Map(), // 标签 id → 最近一次看到的组 id
  ready: null,
};

// ── 启动 / 持久化 ─────────────────────────────────────────────────────────────

st.ready = (async () => {
  const local = await chrome.storage.local.get({ enabled: true, id: "", name: "", scope: "all" });
  st.enabled = local.enabled !== false;
  st.id = local.id || crypto.randomUUID().replace(/-/g, "");
  if (!local.id) await chrome.storage.local.set({ id: st.id });
  st.name = String(local.name || "");
  st.scope = local.scope === "shared" ? "shared" : "all";
  await restore();
  for (const t of await chrome.tabs.query({})) st.tabGroup.set(t.id, t.groupId);
  st.email = await profileEmail();
  chrome.alarms.create("wb-keepalive", { periodInMinutes: 0.5 });
  paint();
  void connect();
})();

// 浏览器启动 / 扩展装好时把 service worker 叫起来：恢复出来的会话组要马上认回（闹钟不保证跨重启还在）
chrome.runtime.onStartup.addListener(() => void st.ready);
chrome.runtime.onInstalled.addListener(() => void st.ready);

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== "wb-keepalive") return;
  void st.ready.then(connect);
  void st.ready.then(sweep);
});

// 组的登记存 storage.local（浏览器重启、扩展重载都不丢），每个组带上当时的标签（id + 地址 + 是不是 agent 开的）当指纹；
// 原地接手的记录存 storage.session：标签 id 只在浏览器这一次运行里有效，重启后本来就该清空。
async function persist() {
  clearTimeout(persist.timer);
  const tabs = await chrome.tabs.query({}).catch(() => []);
  const groups = [...st.groups].map(([gid, meta]) => ({
    gid,
    meta,
    tabs: tabs.filter((t) => t.groupId === gid).map((t) => ({ id: t.id, url: t.url || t.pendingUrl || "", created: st.created.has(t.id) })),
  }));
  await chrome.storage.local.set({ book: { v: 2, sharedGroup: st.sharedGroup, groups } });
  await chrome.storage.session.set({ grants: [...st.grants] });
}

function persistSoon() {
  clearTimeout(persist.timer);
  persist.timer = setTimeout(() => void persist(), 1500);
}

const baseTitle = (meta) => `${meta.agent}${meta.title ? ` · ${clipTitle(meta.title, 14)}` : ""}`;

// 把登记过的组认回来。扩展重载 / service worker 重启：组 id 还是原来的；浏览器重启：id 全换了，按我们写上去的标题找。
// 从没登记过（1.0 升上来的第一次启动）：标题长得像会话组的都收编成「旧组」，照闲置规则折叠、收掉。
async function restore() {
  const [{ book }, sess, allGroups, allTabs] = await Promise.all([
    chrome.storage.local.get({ book: null }),
    chrome.storage.session.get({ grants: [] }),
    chrome.tabGroups.query({}),
    chrome.tabs.query({}),
  ]);
  const titleOf = (g) => String(g.title || "").replace(STATUS_TAIL, "");
  const taken = new Set();
  const sharedLike = (g) => titleOf(g) === SHARED_TITLE && (g.color === "grey" || g.color === "red");
  if (book) {
    for (const entry of book.groups || []) {
      const want = baseTitle(entry.meta);
      const g = allGroups.find((x) => x.id === entry.gid && titleOf(x) === want) || allGroups.find((x) => !taken.has(x.id) && titleOf(x) === want);
      if (!g) continue;
      taken.add(g.id);
      st.groups.set(g.id, { ...entry.meta, folded: Boolean(g.collapsed) });
      const mine = (entry.tabs || []).filter((x) => x.created);
      for (const t of allTabs) {
        if (t.groupId === g.id && mine.some((x) => x.id === t.id || (x.url && x.url === (t.url || t.pendingUrl)))) st.created.add(t.id);
      }
    }
    const shared = allGroups.find((x) => x.id === book.sharedGroup && sharedLike(x)) || allGroups.find((x) => !taken.has(x.id) && sharedLike(x));
    st.sharedGroup = shared ? shared.id : -1;
  } else {
    const names = { Claude: "claude", Codex: "codex", dimensio: "dimensio", Antigravity: "agy", Agent: "agent" };
    for (const g of allGroups) {
      const m = titleOf(g).match(/^(Claude|Codex|dimensio|Antigravity|Agent)(?: · (.+))?$/);
      if (m && ["blue", "green", "purple", "cyan", "yellow", "red"].includes(g.color)) {
        // 旧组：不知道是哪个会话的，也不知道哪些标签是 agent 开的——都当它开的；直接算作闲置够久、下一轮清扫就折叠
        st.groups.set(g.id, { owner: `legacy:${g.id}`, by: names[m[1]], agent: m[1], title: m[2] || "", used: Date.now() - FOLD_MS, legacy: true });
      } else if (sharedLike(g) && st.sharedGroup < 0) st.sharedGroup = g.id;
    }
  }
  const alive = new Set(allTabs.map((t) => t.id));
  for (const [tabId, grant] of sess.grants || []) if (alive.has(Number(tabId)) && grant?.owner) st.grants.set(Number(tabId), grant);
  await persist();
}

async function validGroup(id) {
  if (!(id >= 0)) return -1;
  try {
    await chrome.tabGroups.get(id);
    return id;
  } catch {
    return -1;
  }
}

async function profileEmail() {
  try {
    const u = await chrome.identity.getProfileUserInfo({ accountStatus: "ANY" });
    return String(u?.email || "");
  } catch {
    return "";
  }
}

// 自己装在哪种浏览器里：同一台电脑上 Edge、Chrome（以及同一浏览器的不同用户配置）可以各装一份，客户端按实例 id 区分
function browserKind() {
  const brands = navigator.userAgentData?.brands || [];
  if (brands.some((b) => /Edge/i.test(b.brand)) || /Edg\//.test(navigator.userAgent)) return "edge";
  if (brands.some((b) => /Google Chrome/i.test(b.brand))) return "chrome";
  if (brands.some((b) => /Brave/i.test(b.brand))) return "brave";
  return "chromium";
}

function uaSummary() {
  const brands = navigator.userAgentData?.brands || [];
  const kind = browserKind();
  const name = { edge: "Edge", chrome: "Chrome", brave: "Brave", chromium: "Chromium" }[kind];
  const re = { edge: /Edge/i, chrome: /Google Chrome/i, brave: /Brave/i, chromium: /Chromium/i }[kind];
  const b = brands.find((x) => re.test(x.brand));
  if (b) return `${name} ${b.version}`;
  const m = navigator.userAgent.match(kind === "edge" ? /Edg\/(\d+)/ : /Chrome\/(\d+)/);
  return m ? `${name} ${m[1]}` : name;
}

// ── 与客户端的连接 ────────────────────────────────────────────────────────────

// 按顺序探 PORTS：先用普通 HTTP 问一声（找不到时不会在控制台刷一串 WebSocket 连接失败），是 bridge 再升级。
async function findPort() {
  for (const port of st.port ? [st.port, ...PORTS.filter((p) => p !== st.port)] : PORTS) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}${LINK_PATH}`, { signal: AbortSignal.timeout(1500), cache: "no-store" });
      const j = await r.json().catch(() => null);
      if (j?.app === "bridge-web-bridge") return port;
    } catch {
      /* 没在听 */
    }
  }
  return 0;
}

async function connect() {
  if (!st.enabled || st.connecting) return;
  if (st.ws && (st.ws.readyState === WebSocket.CONNECTING || st.ws.readyState === WebSocket.OPEN)) return;
  clearTimeout(st.retryTimer);
  st.connecting = true;
  let port = 0;
  try {
    port = await findPort();
  } finally {
    st.connecting = false;
  }
  if (!port) {
    st.lastError = "找不到本机的 bridge 桌面客户端——它没在运行，或版本太旧（要支持 Web Bridge 的版本）";
    notifyPopup();
    scheduleReconnect();
    return;
  }
  let sock;
  try {
    sock = new WebSocket(`ws://127.0.0.1:${port}${LINK_PATH}?id=${encodeURIComponent(st.id)}&kind=${browserKind()}`);
  } catch (e) {
    st.lastError = `连接失败：${e.message}`;
    scheduleReconnect();
    return;
  }
  st.ws = sock;
  st.port = port;
  sock.onopen = () => {
    if (st.ws !== sock) return;
    send({ t: "hello", protocol: 1, id: st.id, kind: browserKind(), browser: uaSummary(), version: VERSION, email: st.email, name: st.name });
  };
  sock.onmessage = (ev) => {
    if (st.ws !== sock) return;
    let m;
    try {
      m = JSON.parse(ev.data);
    } catch {
      return;
    }
    void onMessage(m);
  };
  sock.onclose = () => {
    if (st.ws !== sock) return;
    st.ws = null;
    const was = st.linked;
    st.linked = false;
    st.acting.clear();
    st.chans.clear();
    st.discover.clear();
    st.lastError = was ? "与 bridge 客户端的连接断开了，正在重连" : "连不上 bridge 客户端";
    void detachAll("客户端断开");
    paint();
    scheduleReconnect();
  };
  sock.onerror = () => {};
}

function scheduleReconnect() {
  if (!st.enabled) return;
  clearTimeout(st.retryTimer);
  const wait = Math.min(15000, 1000 * 2 ** st.retry);
  st.retry = Math.min(st.retry + 1, 4);
  st.retryTimer = setTimeout(() => void connect(), wait);
}

function send(obj) {
  if (st.ws?.readyState === WebSocket.OPEN) st.ws.send(JSON.stringify(obj));
}

function disconnect() {
  clearTimeout(st.retryTimer);
  const s = st.ws;
  st.ws = null;
  st.linked = false;
  st.acting.clear();
  st.chans.clear();
  st.discover.clear();
  try {
    s?.close();
  } catch {}
  void detachAll("已暂停");
}

async function onMessage(m) {
  switch (m.t) {
    case "hello": {
      // 从磁盘加载的解压扩展：客户端带的扩展文件更新了就自己重载一次（同一版本只试一次，防来回重载）
      if (m.expectVersion && m.expectVersion !== VERSION) {
        const { reloadedFor } = await chrome.storage.local.get({ reloadedFor: "" });
        if (reloadedFor !== m.expectVersion) {
          await chrome.storage.local.set({ reloadedFor: m.expectVersion });
          chrome.runtime.reload();
          return;
        }
      }
      st.linked = true;
      st.client = String(m.client || "");
      st.lastError = "";
      st.retry = 0;
      paint();
      break;
    }
    case "ping":
      send({ t: "pong" });
      break;
    case "replaced":
      break; // 同一实例的新连接顶掉了这条旧的：旧 socket 的 onclose 不会再动状态（st.ws 已不是它）
    case "activity":
      if (m.on) {
        st.acting.add(String(m.owner));
        touchOwner(String(m.owner));
      } else st.acting.delete(String(m.owner));
      paint();
      break;
    case "release": // 客户端报来：这些会话没了（删了 / 归档了）——收掉它们的组，交还它们接手的标签
      for (const owner of Array.isArray(m.owners) ? m.owners : []) await releaseOwner(String(owner), "会话已结束");
      paint();
      break;
    case "open":
      await openChannel(String(m.ch), m.owner || {}, String(m.target || ""));
      break;
    case "close":
      await closeChannel(String(m.ch));
      break;
    case "cdp": {
      const c = st.chans.get(String(m.ch));
      if (!c) send({ t: "res", ch: m.ch, id: m.id, error: "频道没开" });
      else if (c.type === "b") await browserCommand(String(m.ch), c.owner, m.id, m.method, m.params || {});
      else await pageCommand(String(m.ch), c.tab, m.id, m.method, m.params || {});
      break;
    }
    case "rpc":
      await rpc(m.rid, m.op, m.args || {});
      break;
  }
}

// ── 标签归谁 ───────────────────────────────────────────────────────────────────

const tid = (tabId) => `t${tabId}`;
const tabIdOf = (target) => (/^t\d+$/.test(String(target)) ? Number(String(target).slice(1)) : NaN);

function groupOwner(groupId) {
  return st.groups.get(groupId)?.owner || "";
}

const RESTRICTED = /^(edge|chrome|about:(?!blank)|chrome-extension|extension|view-source|devtools):/i;
const STORE = /microsoftedge\.microsoft\.com\/addons|chromewebstore\.google\.com/i;
// 浏览器自己的页面（设置、扩展页、商店）：调试器挂不上，也不该交给 agent
const restrictedUrl = (url) => RESTRICTED.test(url || "") || STORE.test(url || "");

// 'mine' = 在这个会话自己的组里；'granted' = 用户自己开的、这个会话原地接手过的；'shared' = 在「Web Bridge」组里；
// 'open' = 用户打开着、这个会话还没接手的（范围开着「全部打开的」才有）；null = 这个会话碰不到
function visibility(tab, owner) {
  if (!tab) return null;
  const gid = tab.groupId ?? -1;
  if (gid >= 0 && gid === st.sharedGroup) return "shared";
  if (gid >= 0 && st.groups.has(gid)) return groupOwner(gid) === owner ? "mine" : null;
  if (st.grants.get(tab.id)?.owner === owner) return "granted";
  if (st.scope === "all" && !tab.incognito && !restrictedUrl(tab.url || tab.pendingUrl)) return "open";
  return null;
}

// 这个会话名下的标签（列在它的 tabs 里、标签变化推给它）
const owns = (tab, owner) => {
  const v = visibility(tab, owner);
  return v === "mine" || v === "granted";
};

const cantReach = () =>
  st.scope === "shared"
    ? "这个标签不在你的标签组里，也不在用户分享的「Web Bridge」组里（用户把可接手的范围设成了「只有我分享的」）"
    : "这个标签接不了：它在别的会话的标签组里，或者是浏览器自己的页面 / 无痕窗口";

function ownerLabel(owner) {
  const o = st.owners.get(owner) || [...st.groups.values()].find((g) => g.owner === owner);
  if (!o) return "另一个会话";
  return o.title ? `${o.agent} 的会话「${o.title}」` : `${o.agent} 的另一个会话`;
}

function holderOwner(tabId) {
  const ch = st.holders.get(tabId);
  return ch ? st.chans.get(ch)?.owner || "" : "";
}

function tabInfo(t, owner) {
  const ho = holderOwner(t.id);
  return {
    id: tid(t.id),
    url: t.url || t.pendingUrl || "",
    title: t.title || "",
    active: Boolean(t.active),
    windowId: t.windowId,
    heldBy: ho && ho !== owner ? ownerLabel(ho) : "",
    // 用户自己开的、这个会话原地接手的：close 不关它
    ...(st.grants.get(t.id)?.owner === owner ? { adopted: true } : {}),
  };
}

function targetInfo(t) {
  const info = { targetId: tid(t.id), type: "page", url: t.url || t.pendingUrl || "", title: t.title || "", attached: st.holders.has(t.id) };
  if (t.openerTabId != null) info.openerId = tid(t.openerTabId);
  return info;
}

async function rpc(rid, op, args) {
  try {
    let result;
    if (op === "list") {
      const owner = String(args.owner || "");
      const tabs = await chrome.tabs.query({});
      const front = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
      const normal = new Set((await chrome.windows.getAll({ windowTypes: ["normal"] }).catch(() => [])).map((w) => w.id));
      // 用户此刻看着的那个标签（最近用过的普通窗口里的当前标签）：不管它归在哪一栏，都标出来
      const info = (t) => ({ ...tabInfo(t, owner), ...(front && t.active && t.windowId === front.id ? { current: true } : {}) });
      const open = tabs
        .filter((t) => normal.has(t.windowId) && visibility(t, owner) === "open")
        .sort((a, b) => Number(Boolean(front && b.active && b.windowId === front.id)) - Number(Boolean(front && a.active && a.windowId === front.id)) || Number(b.active) - Number(a.active) || (b.lastAccessed || 0) - (a.lastAccessed || 0));
      result = {
        mine: tabs.filter((t) => owns(t, owner)).map(info),
        shared: tabs.filter((t) => visibility(t, owner) === "shared").map(info),
        open: open.slice(0, OPEN_LIMIT).map(info),
        openTotal: open.length,
        scope: st.scope,
      };
    } else if (op === "owners") {
      result = await ownerRows();
    } else if (op === "tab") {
      const t = await chrome.tabs.get(tabIdOf(args.target));
      const w = await chrome.windows.get(t.windowId);
      result = { active: t.active, windowFocused: w.focused, windowState: w.state, url: t.url || "", title: t.title || "" };
    } else throw new Error(`未知 rpc：${op}`);
    send({ t: "rpcres", rid, result });
  } catch (e) {
    send({ t: "rpcres", rid, error: e.message || String(e) });
  }
}

// ── 频道 ─────────────────────────────────────────────────────────────────────

function rememberOwner(owner, meta) {
  if (!owner) return;
  const o = { by: String(meta.by || "agent"), agent: String(meta.agent || meta.by || "Agent"), title: String(meta.title || "") };
  st.owners.set(owner, o);
  // 会话后来才有标题 / 改了标题：组标题跟着换（重启后按标题认组，登记也要一起改）
  for (const g of st.groups.values()) {
    if (g.owner === owner && o.title && g.title !== o.title) {
      g.title = o.title;
      persistSoon();
    }
  }
}

// 会话动了它的浏览器：闲置计时归零，折叠着的组展开
function touchOwner(owner) {
  const now = Date.now();
  for (const [gid, meta] of st.groups) {
    if (meta.owner !== owner) continue;
    meta.used = now;
    if (meta.folded) {
      meta.folded = false;
      chrome.tabGroups.update(gid, { collapsed: false }).catch(() => {});
    }
  }
  for (const g of st.grants.values()) if (g.owner === owner) g.used = now;
  persistSoon();
}

async function openChannel(ch, meta, target) {
  const owner = String(meta.key || "");
  rememberOwner(owner, meta);
  if (ch.startsWith("b:")) {
    st.chans.set(ch, { type: "b", owner });
    send({ t: "opened", ch });
    return;
  }
  const tabId = tabIdOf(target);
  try {
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      throw new Error("这个标签已经关了");
    }
    const seen = visibility(tab, owner);
    if (!seen) throw new Error(cantReach());
    const held = st.holders.get(tabId);
    if (held && held !== ch) {
      const h = st.chans.get(held);
      if (h && h.owner !== owner) throw new Error(`这个标签正被 ${ownerLabel(h.owner)} 使用，等它用完或换一个标签`);
      st.chans.delete(held);
      st.holders.delete(tabId);
      send({ t: "closed", ch: held, reason: "同一会话重新附着" });
      await chrome.debugger.detach({ tabId }).catch(() => {});
    }
    try {
      await chrome.debugger.attach({ tabId }, "1.3");
    } catch (e) {
      // service worker 重启过：调试器其实还挂在我们手里——摘了重挂
      if (!/already attached/i.test(e.message || "")) throw e;
      await chrome.debugger.detach({ tabId }).catch(() => {});
      await chrome.debugger.attach({ tabId }, "1.3");
    }
    st.holders.set(tabId, ch);
    st.chans.set(ch, { type: "p", owner, tab: tabId });
    // 用户自己打开的标签：原地接手，记一笔（不挪它、不进组）；之前接手过它的别的会话让位
    if (seen === "open" || seen === "granted") st.grants.set(tabId, { owner, used: Date.now() });
    touchOwner(owner);
    send({ t: "opened", ch });
    await ensureOverlay(tabId);
    pushOverlay(tabId);
    paint();
  } catch (e) {
    send({ t: "closed", ch, reason: e.message || String(e) });
  }
}

async function closeChannel(ch) {
  const c = st.chans.get(ch);
  st.chans.delete(ch);
  st.discover.delete(ch);
  if (!c || c.type !== "p") return;
  if (st.holders.get(c.tab) !== ch) return;
  st.holders.delete(c.tab);
  await chrome.debugger.detach({ tabId: c.tab }).catch(() => {});
  pushOverlay(c.tab);
  paint();
}

async function detachAll(reason, owner = "") {
  for (const [tabId, ch] of [...st.holders]) {
    const c = st.chans.get(ch);
    if (owner && c?.owner !== owner) continue;
    st.holders.delete(tabId);
    st.chans.delete(ch);
    await chrome.debugger.detach({ tabId }).catch(() => {});
    pushOverlay(tabId);
    send({ t: "closed", ch, reason });
  }
}

chrome.debugger.onEvent.addListener((src, method, params) => {
  const ch = st.holders.get(src.tabId);
  if (ch) send({ t: "evt", ch, method, params });
});

chrome.debugger.onDetach.addListener((src, reason) => {
  const ch = st.holders.get(src.tabId);
  if (!ch) return;
  const owner = st.chans.get(ch)?.owner || "";
  st.holders.delete(src.tabId);
  st.chans.delete(ch);
  pushOverlay(src.tabId);
  const why = reason === "canceled_by_user" ? "用户在浏览器顶部的调试提示条上点了「取消」" : reason === "target_closed" ? "标签关了" : String(reason);
  send({ t: "closed", ch, reason: why });
  // 「正在调试此浏览器」提示条上的「取消」= 叫停
  if (reason === "canceled_by_user") requestStop(owner, "canceled_by_user");
  paint();
});

// ── Target 域（会话用它管理自己的标签：发现 / 新建 / 关闭 / 切换）──────────────────────

async function browserCommand(ch, owner, id, method, params) {
  try {
    let result = {};
    switch (method) {
      case "Target.setDiscoverTargets": {
        if (params.discover) {
          st.discover.add(ch);
          for (const t of await chrome.tabs.query({})) if (owns(t, owner)) emitTo(ch, "Target.targetCreated", { targetInfo: targetInfo(t) });
        } else st.discover.delete(ch);
        break;
      }
      case "Target.createTarget": {
        const tab = await createOwnerTab(owner, String(params.url || "about:blank"));
        result = { targetId: tid(tab.id) };
        break;
      }
      case "Target.closeTarget": {
        const tabId = tabIdOf(params.targetId);
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (!tab) {
          result = { success: true };
          break;
        }
        if (visibility(tab, owner) !== "mine" || !st.created.has(tabId)) throw new Error("这个标签不是你开的，不能关（用户的标签只能由他自己关）");
        await chrome.tabs.remove(tabId);
        result = { success: true };
        break;
      }
      case "Target.activateTarget": {
        const tabId = tabIdOf(params.targetId);
        const tab = await chrome.tabs.get(tabId);
        if (!visibility(tab, owner)) throw new Error(cantReach());
        await chrome.tabs.update(tabId, { active: true });
        break;
      }
      default:
        throw new Error(`${method} 不能经 Web Bridge 使用`);
    }
    send({ t: "res", ch, id, result });
  } catch (e) {
    send({ t: "res", ch, id, error: e.message || String(e) });
  }
}

function emitTo(ch, method, params) {
  send({ t: "evt", ch, method, params });
}

// 标签的变化推给看得见它的会话（自己组里的，或正附着着它的）
function emitTarget(method, tab, prevOwner = "") {
  for (const ch of st.discover) {
    const owner = st.chans.get(ch)?.owner;
    if (!owner) continue;
    if (method === "Target.targetDestroyed") {
      emitTo(ch, method, { targetId: tid(typeof tab === "number" ? tab : tab.id) });
      continue;
    }
    const sees = owns(tab, owner) || holderOwner(tab.id) === owner || prevOwner === owner;
    if (sees) emitTo(ch, method, { targetInfo: targetInfo(tab) });
  }
}

async function ownerGroup(owner) {
  for (const [gid, meta] of st.groups) {
    if (meta.owner !== owner) continue;
    if ((await validGroup(gid)) >= 0) return gid;
    st.groups.delete(gid);
  }
  return -1;
}

// 新标签开在会话的组所在的窗口（还没有组就开在最近用的窗口并建组）
async function createOwnerTab(owner, url) {
  let gid = await ownerGroup(owner);
  const windowId = gid >= 0 ? (await chrome.tabGroups.get(gid)).windowId : (await lastNormalWindow()).id;
  const tab = await chrome.tabs.create({ windowId, url, active: true });
  st.created.add(tab.id);
  if (gid >= 0) await chrome.tabs.group({ tabIds: [tab.id], groupId: gid });
  else {
    gid = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId } });
    const meta = st.owners.get(owner) || { by: "agent", agent: "Agent", title: "" };
    st.groups.set(gid, { owner, ...meta, used: Date.now() });
  }
  st.tabGroup.set(tab.id, gid);
  touchOwner(owner);
  await persist();
  paint();
  return tab;
}

async function lastNormalWindow() {
  try {
    return await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
  } catch {
    return chrome.windows.create({ url: "about:blank", focused: false });
  }
}

// ── 标签页的 CDP：转发，外加两处「让人看得见」的加工 ───────────────────────────────

async function pageCommand(ch, tabId, id, method, params) {
  if (st.holders.get(tabId) !== ch) {
    send({ t: "res", ch, id, error: "这个标签已经不归你了（被收回或换了会话）" });
    return;
  }
  try {
    let result;
    if (method === "Input.dispatchMouseEvent") await pointerFx(tabId, params);
    if (method === "Page.captureScreenshot") {
      // agent 截图里不要有我们自己的氛围灯和指针
      await overlayCall(tabId, { type: "wb:hide" });
      try {
        result = await captureScreenshot(tabId, params);
      } finally {
        void overlayCall(tabId, { type: "wb:show" });
      }
    } else {
      result = await chrome.debugger.sendCommand({ tabId }, method, params);
    }
    send({ t: "res", ch, id, result: result || {} });
  } catch (e) {
    send({ t: "res", ch, id, error: e.message || String(e) });
  }
}

// 后台标签（用户正看着同一窗口的别的标签）不出新帧，截图会一直等：等不到就把它切到前台再截
async function captureScreenshot(tabId, params) {
  const first = chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot", params);
  const timeout = new Promise((r) => setTimeout(() => r(null), 4000));
  const got = await Promise.race([first, timeout]);
  if (got) return got;
  await chrome.tabs.update(tabId, { active: true }).catch(() => {});
  return chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot", params);
}

// 指针先走过去再点：mouseMoved 等页面上的指针动画落到位；按下时出一圈涟漪。
async function pointerFx(tabId, p) {
  if (p.type === "mouseMoved") await overlayCall(tabId, { type: "wb:move", x: p.x, y: p.y });
  else if (p.type === "mousePressed") void overlayCall(tabId, { type: "wb:press", x: p.x, y: p.y });
}

// ── 页面覆盖层（overlay.js）─────────────────────────────────────────────────────

async function ensureOverlay(tabId) {
  const ok = await overlayCall(tabId, { type: "wb:ping" });
  if (ok?.ok) return;
  await chrome.scripting.executeScript({ target: { tabId }, files: ["overlay.js"], injectImmediately: true }).catch(() => {});
}

function overlayCall(tabId, msg) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      done = true;
      resolve(null);
    }, 900);
    try {
      chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }, (r) => {
        void chrome.runtime.lastError;
        if (done) return;
        clearTimeout(timer);
        resolve(r ?? null);
      });
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

function overlayState(tabId) {
  const owner = holderOwner(tabId);
  const o = st.owners.get(owner);
  return { type: "wb:state", attached: Boolean(owner), acting: Boolean(owner) && st.acting.has(owner) && st.linked, agent: o?.agent || "Agent" };
}

function pushOverlay(tabId) {
  void overlayCall(tabId, overlayState(tabId));
}

// 被附着的标签导航了：新文档里重新放上覆盖层（只注入附着着的标签，别的页面一概不碰）
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0 || !st.holders.has(d.tabId)) return;
  void ensureOverlay(d.tabId).then(() => pushOverlay(d.tabId));
});

// ── 标签组的进出 ──────────────────────────────────────────────────────────────

// 会话自己的标签里弹出来的新标签（target=_blank / window.open）跟着进那个会话的组。
// Chrome 多半已经把它放进了打开者的组（这时不会再有 groupId 变化的 onUpdated）——当场就告诉那个会话，
// 它才能在动作结果里说「页面新开了一个标签，已切到它」。
chrome.tabs.onCreated.addListener((tab) => {
  st.tabGroup.set(tab.id, tab.groupId);
  if (tab.openerTabId == null) return;
  void (async () => {
    const opener = await chrome.tabs.get(tab.openerTabId).catch(() => null);
    if (!opener || !st.groups.has(opener.groupId)) return;
    const owner = groupOwner(opener.groupId);
    st.created.add(tab.id);
    if (tab.groupId !== opener.groupId) await chrome.tabs.group({ tabIds: [tab.id], groupId: opener.groupId }).catch(() => {});
    st.tabGroup.set(tab.id, opener.groupId);
    const info = { ...targetInfo({ ...tab, groupId: opener.groupId }), openerId: tid(opener.id) };
    for (const ch of st.discover) if (st.chans.get(ch)?.owner === owner) emitTo(ch, "Target.targetCreated", { targetInfo: info });
    await persist();
  })();
});

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if ("groupId" in info) {
    const prev = st.tabGroup.get(tabId);
    st.tabGroup.set(tabId, tab.groupId);
    const prevOwner = groupOwner(prev);
    // 进了某个会话的组或「Web Bridge」组：归属由组说了算，原地接手的那一笔作废
    if (st.groups.has(tab.groupId) || tab.groupId === st.sharedGroup) st.grants.delete(tabId);
    // 附着着它的会话不该再用它（用户把它从这个会话的组里拖走 / 拖进了别的会话的组）= 收回
    const holder = st.holders.get(tabId);
    if (holder) {
      const owner = st.chans.get(holder)?.owner;
      if ((prevOwner === owner && groupOwner(tab.groupId) !== owner) || !visibility(tab, owner)) {
        st.holders.delete(tabId);
        st.chans.delete(holder);
        void chrome.debugger.detach({ tabId }).catch(() => {});
        pushOverlay(tabId);
        send({ t: "closed", ch: holder, reason: "用户把这个标签拖出了组，收回了授权" });
      }
    }
    if (prevOwner && groupOwner(tab.groupId) !== prevOwner) {
      for (const ch of st.discover) if (st.chans.get(ch)?.owner === prevOwner) emitTo(ch, "Target.targetDestroyed", { targetId: tid(tabId) });
    }
    if (st.groups.has(tab.groupId) && groupOwner(tab.groupId) !== prevOwner) emitTarget("Target.targetCreated", tab);
    persistSoon();
    paint();
    return;
  }
  if ("title" in info || "url" in info) emitTarget("Target.targetInfoChanged", tab);
  if ("url" in info && st.groups.has(tab.groupId)) persistSoon(); // 登记里的地址是重启后认标签用的指纹
});

chrome.tabs.onRemoved.addListener((tabId) => {
  const known = st.grants.has(tabId) || (st.tabGroup.has(tabId) && (st.groups.has(st.tabGroup.get(tabId)) || st.tabGroup.get(tabId) === st.sharedGroup));
  st.tabGroup.delete(tabId);
  st.created.delete(tabId);
  st.grants.delete(tabId);
  if (known) emitTarget("Target.targetDestroyed", tabId);
  persistSoon();
});

chrome.tabGroups.onRemoved.addListener((g) => {
  if (g.id === st.sharedGroup) st.sharedGroup = -1;
  st.groups.delete(g.id);
  persistSoon();
});

// ── 清理：闲置的组折叠、收掉；会话没了立刻收 ────────────────────────────────────

async function dropHolder(tabId, reason) {
  const ch = st.holders.get(tabId);
  if (!ch) return;
  st.holders.delete(tabId);
  st.chans.delete(ch);
  await chrome.debugger.detach({ tabId }).catch(() => {});
  pushOverlay(tabId);
  send({ t: "closed", ch, reason });
}

// 收掉一个会话组：agent 开的标签关掉，用户拖进去的只移出组（组空了浏览器自己会删掉它）。
// keepViewed：某个窗口此刻正显示着的那个标签不关，只移出组（自动清理时用，免得用户眼前的页面凭空消失）。
async function dissolve(gid, reason, { keepViewed = true } = {}) {
  const meta = st.groups.get(gid);
  if (!meta) return;
  const tabs = await chrome.tabs.query({ groupId: gid }).catch(() => []);
  const close = [];
  const keep = [];
  for (const t of tabs) ((st.created.has(t.id) || meta.legacy) && !(keepViewed && t.active) ? close : keep).push(t.id);
  for (const id of [...close, ...keep]) await dropHolder(id, reason);
  st.groups.delete(gid);
  if (keep.length) await chrome.tabs.ungroup(keep).catch(() => {});
  if (close.length) await chrome.tabs.remove(close).catch(() => {});
  for (const id of keep) st.created.delete(id);
  await persist();
}

async function releaseOwner(owner, reason, opts) {
  for (const [gid, meta] of [...st.groups]) if (meta.owner === owner) await dissolve(gid, reason, opts);
  for (const [tabId, g] of [...st.grants]) {
    if (g.owner !== owner) continue;
    st.grants.delete(tabId);
    if (holderOwner(tabId) === owner) await dropHolder(tabId, reason);
  }
  st.owners.delete(owner);
  st.acting.delete(owner);
  await persist();
}

const ownerBusy = (owner) => (st.linked && st.acting.has(owner)) || [...st.holders.keys()].some((tabId) => holderOwner(tabId) === owner);

// 每半分钟一轮（wb-keepalive 闹钟）
async function sweep() {
  const now = Date.now();
  for (const [gid, meta] of [...st.groups]) {
    if ((await validGroup(gid)) < 0) {
      st.groups.delete(gid);
      continue;
    }
    if (ownerBusy(meta.owner)) {
      meta.used = now;
      continue;
    }
    const idle = now - (meta.used || now);
    if (idle >= DISSOLVE_MS) await dissolve(gid, "标签组闲置太久，已清理");
    else if (idle >= FOLD_MS && !meta.folded) {
      // 用户正看着组里的某个标签：这一轮先不折叠
      const tabs = await chrome.tabs.query({ groupId: gid }).catch(() => []);
      if (tabs.some((t) => t.active)) continue;
      meta.folded = true;
      await chrome.tabGroups.update(gid, { collapsed: true }).catch(() => {});
    }
  }
  for (const [tabId, g] of [...st.grants]) {
    if (!st.holders.has(tabId) && now - (g.used || now) >= DISSOLVE_MS) st.grants.delete(tabId);
  }
  persistSoon();
  paint();
}

// 这个浏览器里有标签的会话：弹窗的会话列表、客户端对账（问服务端哪些会话已经没了）都用它
async function ownerRows() {
  const tabs = await chrome.tabs.query({});
  const now = Date.now();
  const rows = new Map();
  const row = (owner, meta) => {
    let r = rows.get(owner);
    if (!r) {
      const o = meta || st.owners.get(owner) || { by: "agent", agent: "Agent", title: "" };
      const cut = owner.indexOf(":");
      r = { key: owner, by: o.by, session: cut >= 0 ? owner.slice(cut + 1) : "", agent: o.agent, title: o.title, tabs: 0, adopted: 0, group: false, folded: false, idleMs: 0, used: 0, legacy: Boolean(o.legacy) };
      rows.set(owner, r);
    }
    return r;
  };
  for (const [gid, meta] of st.groups) {
    const r = row(meta.owner, meta);
    r.group = true;
    r.folded = r.folded || Boolean(meta.folded);
    r.tabs += tabs.filter((t) => t.groupId === gid).length;
    r.used = Math.max(r.used, meta.used || 0);
  }
  for (const [tabId, g] of st.grants) {
    if (!tabs.some((t) => t.id === tabId)) continue;
    const r = row(g.owner);
    r.adopted += 1;
    r.used = Math.max(r.used, g.used || 0);
  }
  return [...rows.values()].map((r) => ({ ...r, acting: st.linked && st.acting.has(r.key), busy: ownerBusy(r.key), idleMs: r.used ? Math.max(0, now - r.used) : 0 }));
}

// ── 状态显示：组标题 / 颜色、工具栏徽标、弹窗 ───────────────────────────────────

function statusWord() {
  if (!st.enabled) return "paused";
  if (!st.linked) return "offline";
  return st.acting.size ? "acting" : "ready";
}

const clipTitle = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

function paint() {
  const word = statusWord();
  for (const [gid, meta] of st.groups) {
    const acting = st.acting.has(meta.owner) && st.linked;
    const base = baseTitle(meta);
    const title = acting ? `${base} · 操作中` : word === "offline" ? `${base} · 未连接` : word === "paused" ? `${base} · 已暂停` : base;
    chrome.tabGroups.update(gid, { title, color: acting ? "red" : AGENT_COLOR[meta.by] || "cyan" }).catch(() => {});
  }
  if (st.sharedGroup >= 0) {
    const sharedActing = [...st.holders.keys()].some((tabId) => st.tabGroup.get(tabId) === st.sharedGroup && st.acting.has(holderOwner(tabId)));
    const title = sharedActing ? `${SHARED_TITLE} · 操作中` : word === "offline" ? `${SHARED_TITLE} · 未连接` : word === "paused" ? `${SHARED_TITLE} · 已暂停` : SHARED_TITLE;
    chrome.tabGroups.update(st.sharedGroup, { title, color: sharedActing ? "red" : "grey" }).catch(() => {});
  }
  const badge = { paused: ["", "#8a857c"], offline: ["", "#8a857c"], ready: ["", "#282521"], acting: ["●", "#C8412B"] }[word];
  chrome.action.setBadgeText({ text: badge[0] }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: badge[1] }).catch(() => {});
  chrome.action.setTitle({ title: { paused: "Web Bridge · 已暂停", offline: "Web Bridge · 未连接", ready: "Web Bridge · 已连接", acting: "Web Bridge · 正在操作" }[word] }).catch(() => {});
  for (const tabId of st.holders.keys()) pushOverlay(tabId);
  notifyPopup();
}

async function popupState(activeTab) {
  const t = activeTab;
  const restricted = !t || restrictedUrl(t.url);
  const tabs = await chrome.tabs.query({});
  const sessions = (await ownerRows()).filter((x) => x.tabs || x.adopted);
  const grant = t ? st.grants.get(t.id) : null;
  const grantee = grant ? st.owners.get(grant.owner) || { agent: "Agent", title: "" } : null;
  return {
    status: statusWord(),
    enabled: st.enabled,
    scope: st.scope,
    lastError: st.lastError,
    browser: uaSummary(),
    version: VERSION,
    id: st.id.slice(0, 8),
    name: st.name,
    email: st.email,
    port: st.port,
    client: st.client,
    sessions,
    sharedTabs: st.sharedGroup >= 0 ? tabs.filter((x) => x.groupId === st.sharedGroup).length : 0,
    tab: t
      ? {
          id: t.id,
          title: t.title || "",
          shared: t.groupId >= 0 && t.groupId === st.sharedGroup,
          owned: st.groups.has(t.groupId),
          owner: st.groups.get(t.groupId) || null,
          adoptedBy: grantee,
          restricted,
        }
      : null,
  };
}

function notifyPopup() {
  chrome.runtime.sendMessage({ type: "wb:popup-changed" }).catch(() => {});
}

// owner = '' → 叫停全部会话
function requestStop(owner, reason) {
  send({ t: "stop", owner, reason });
  // 不等客户端：先把手从页面上拿开
  void detachAll("用户叫停", owner);
  if (owner) st.acting.delete(owner);
  else st.acting.clear();
  paint();
}

async function shareTab(tab) {
  st.sharedGroup = await validGroup(st.sharedGroup);
  if (st.sharedGroup >= 0 && (await chrome.tabGroups.get(st.sharedGroup)).windowId === tab.windowId) {
    await chrome.tabs.group({ tabIds: [tab.id], groupId: st.sharedGroup });
  } else {
    // 组只能在一个窗口里：别的窗口的标签另建一个「Web Bridge」组（以最新的为准）
    st.sharedGroup = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
  }
  st.tabGroup.set(tab.id, st.sharedGroup);
  await persist();
  paint();
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    await st.ready;
    switch (msg?.type) {
      case "wb:hello": // overlay 注入后来要状态
        reply(sender.tab ? overlayState(sender.tab.id) : null);
        return;
      case "wb:stop": {
        // 页面上的停止 = 停掉正在操作这个标签的会话；弹窗里带 owner（某个会话）或空（全部）
        const owner = sender.tab ? holderOwner(sender.tab.id) : String(msg.owner || "");
        requestStop(owner, sender.tab ? "page-button" : "popup");
        reply({ ok: true });
        return;
      }
      case "popup:get": {
        const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        reply(await popupState(t));
        return;
      }
      case "popup:share": {
        const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (t) await shareTab(t);
        reply({ ok: true });
        return;
      }
      case "popup:unshare": {
        const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (t && t.groupId >= 0 && (t.groupId === st.sharedGroup || st.groups.has(t.groupId))) await chrome.tabs.ungroup(t.id);
        else if (t && st.grants.has(t.id)) {
          // 原地接手的标签：收回 = 断开那个会话，抹掉这一笔
          await dropHolder(t.id, "用户收回了这个标签");
          st.grants.delete(t.id);
          await persist();
          paint();
        }
        reply({ ok: true });
        return;
      }
      case "popup:scope": {
        st.scope = msg.value === "shared" ? "shared" : "all";
        await chrome.storage.local.set({ scope: st.scope });
        if (st.scope === "shared") {
          // 收紧：已经原地接手的标签一并收回
          for (const tabId of [...st.grants.keys()]) await dropHolder(tabId, "用户把可接手的范围改成了「只有我分享的」");
          st.grants.clear();
          await persist();
        }
        paint();
        reply({ ok: true });
        return;
      }
      case "popup:close": {
        // 关掉某个会话的标签组（owner 为空 = 所有此刻没在操作的会话）：agent 开的标签关掉，其余移出组
        const rows = await ownerRows();
        for (const r of rows) {
          if (msg.owner ? r.key !== msg.owner : r.busy) continue;
          await releaseOwner(r.key, "用户在扩展弹窗里关掉了这个会话的标签", { keepViewed: false });
        }
        paint();
        reply({ ok: true });
        return;
      }
      case "popup:name": {
        st.name = String(msg.value || "").replace(/\s+/g, " ").trim().slice(0, 40);
        await chrome.storage.local.set({ name: st.name });
        send({ t: "info", name: st.name, email: st.email });
        reply({ ok: true });
        return;
      }
      case "popup:enabled": {
        st.enabled = Boolean(msg.value);
        await chrome.storage.local.set({ enabled: st.enabled });
        if (st.enabled) {
          st.retry = 0;
          void connect();
        } else {
          disconnect();
        }
        paint();
        reply({ ok: true });
        return;
      }
      case "popup:reconnect":
        st.retry = 0;
        st.email = await profileEmail();
        void connect();
        reply({ ok: true });
        return;
    }
    reply(null);
  })();
  return true;
});
