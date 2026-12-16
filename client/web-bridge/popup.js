const $ = (id) => document.getElementById(id);

const LINES = {
  paused: ["已暂停", "打开右上角开关，bridge 的 agent 才能用这个浏览器。"],
  offline: ["未连接", ""],
  ready: ["已连接 bridge", "agent 需要用你的浏览器时，会在以会话命名的标签组里工作。"],
  acting: ["agent 正在操作", "页面四边的朱色光表示它正在动手。"],
};

const RULES = {
  all: "agent 自己开的标签在以会话命名的标签组里；你已经打开的标签它可以原地接手，不挪动。它在操作时，页面四边会亮起朱色的光，底部有「停止」。闲置的标签组 30 分钟后折叠，会话结束或闲置 24 小时后关闭。",
  shared: "agent 只碰两种标签：它自己开的（在以会话命名的标签组里），和你放进「Web Bridge」组的。拖出组＝收回。闲置的标签组 30 分钟后折叠，会话结束或闲置 24 小时后关闭。",
};

let editingName = false;

function idleText(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "";
  return m < 60 ? `闲置 ${m} 分钟` : `闲置 ${Math.floor(m / 60)} 小时`;
}

async function refresh() {
  const s = await chrome.runtime.sendMessage({ type: "popup:get" });
  if (!s) return;
  $("enabled").checked = s.enabled;
  $("status").dataset.s = s.status;
  const [line, hint] = LINES[s.status];
  $("statusLine").textContent = line;
  $("statusHint").textContent = s.status === "offline" ? s.lastError || "正在找本机的 bridge 桌面客户端…" : hint;

  const list = $("sessions");
  list.textContent = "";
  for (const x of s.sessions) {
    const li = document.createElement("li");
    const label = document.createElement("span");
    label.className = x.acting ? "who acting" : "who";
    label.textContent = `${x.agent}${x.title ? ` · ${x.title}` : ""}`;
    const n = document.createElement("span");
    n.className = "count";
    n.textContent = [x.tabs ? `${x.tabs} 个标签` : "", x.adopted ? `接手 ${x.adopted} 个` : "", x.busy ? "" : idleText(x.idleMs)].filter(Boolean).join(" · ");
    // 标题一行、数量与闲置时长一行：行尾按钮不挤标题
    const info = document.createElement("div");
    info.className = "info";
    info.append(label, n);
    li.append(info);
    if (x.busy) {
      const stop = document.createElement("button");
      stop.className = "mini";
      stop.textContent = "停止";
      stop.addEventListener("click", async () => {
        await chrome.runtime.sendMessage({ type: "wb:stop", owner: x.key });
        refresh();
      });
      li.append(stop);
    }
    const close = document.createElement("button");
    close.className = "mini";
    close.textContent = "关闭";
    close.title = "关掉这个会话开的标签，交还它接手的标签";
    close.addEventListener("click", async () => {
      await chrome.runtime.sendMessage({ type: "popup:close", owner: x.key });
      refresh();
    });
    li.append(close);
    list.append(li);
  }
  $("sessionBox").hidden = !s.sessions.length;
  $("stopAll").hidden = s.sessions.filter((x) => x.busy).length < 2 && s.status !== "acting";
  $("closeIdle").hidden = s.sessions.filter((x) => !x.busy).length < 2;

  for (const b of [$("scopeAll"), $("scopeShared")]) b.setAttribute("aria-checked", String(b.dataset.v === s.scope));
  $("rule").textContent = RULES[s.scope] || RULES.all;

  const t = s.tab;
  $("tabBox").hidden = !t || !s.enabled;
  if (t) {
    $("tabTitle").textContent = t.title ? `当前标签：${t.title}` : "当前标签";
    const inside = t.shared || t.owned || Boolean(t.adoptedBy);
    // 范围是「全部打开的」时不用分享：会话直接接手
    $("share").hidden = inside || s.scope === "all";
    $("unshare").hidden = !inside;
    $("share").disabled = t.restricted;
    $("tabNote").textContent = t.restricted
      ? "浏览器自己的页面（设置、扩展商店等）不能交给 agent。"
      : t.shared
        ? "这个标签在「Web Bridge」组里，每个会话都能接手它。"
        : t.owned
          ? `这个标签属于 ${t.owner.agent}${t.owner.title ? ` 的会话「${t.owner.title}」` : " 的一个会话"}。`
          : t.adoptedBy
            ? `${t.adoptedBy.agent}${t.adoptedBy.title ? ` 的会话「${t.adoptedBy.title}」` : " 的一个会话"}接手了这个标签。`
            : s.scope === "all"
              ? "agent 可以直接接手这个标签。"
              : "";
  }
  if (!editingName) $("name").value = s.name;
  $("name").placeholder = s.email ? `默认：${s.browser.split(" ")[0]} · ${s.email}` : `默认：${s.browser}`;
  $("sub").textContent = `${s.browser.split(" ")[0]} · bridge 的浏览器通道`;
  $("meta").textContent = `${s.browser} · 扩展 ${s.version} · id ${s.id}${s.port ? ` · 端口 ${s.port}` : ""}${s.sharedTabs ? ` · 已分享 ${s.sharedTabs} 个标签` : ""}`;
}

$("enabled").addEventListener("change", async (e) => {
  await chrome.runtime.sendMessage({ type: "popup:enabled", value: e.target.checked });
  refresh();
});
$("stopAll").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "wb:stop", owner: "" });
  refresh();
});
$("closeIdle").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "popup:close", owner: "" });
  refresh();
});
for (const b of [$("scopeAll"), $("scopeShared")]) {
  b.addEventListener("click", async () => {
    await chrome.runtime.sendMessage({ type: "popup:scope", value: b.dataset.v });
    refresh();
  });
}
$("share").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "popup:share" });
  refresh();
});
$("unshare").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "popup:unshare" });
  refresh();
});
$("name").addEventListener("focus", () => (editingName = true));
$("nameForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const r = await chrome.runtime.sendMessage({ type: "popup:name", value: $("name").value });
  $("nameNote").textContent = r?.ok ? "已保存，agent 下次列浏览器时就用这个名字。" : "保存失败";
  editingName = false;
  refresh();
});

chrome.runtime.onMessage.addListener((m) => {
  if (m?.type === "wb:popup-changed") refresh();
});

refresh();
chrome.runtime.sendMessage({ type: "popup:reconnect" });
