# Web Bridge

bridge 里的 agent（Claude、Codex、Antigravity、dimensio）操作你自己浏览器的唯一通道：装在你的 Edge / Chrome 里，
连本机的 bridge 桌面客户端。它们用你已登录的网站；能碰哪些标签由弹窗里的范围开关定。

## 安装（每个浏览器 / 每个用户配置一次）

1. 地址栏打开 `edge://extensions`（Chrome 是 `chrome://extensions`），打开「开发人员模式」。
2. 「加载解压缩的扩展」，选 bridge 客户端安装目录下的 `web-bridge` 文件夹
   （客户端安装目录下的 `web-bridge`；agent 发现这台电脑还没有连着的浏览器时，会在 `browsers` 结果里给出确切路径，照着告诉你）。
3. 点工具栏上的 Web Bridge 图标：显示「已连接 bridge」就好了（桌面客户端要开着）。
4. 可以在弹窗里给这个浏览器起个名字（例如「工作 Edge」）——agent 列浏览器时看到的就是它，
   你说「用我的工作 Edge」它就能找对。

扩展 ID 固定为 `djagdkhnpkefbkmekmklljnokaajlnbb`（manifest 写死了 `key`），客户端只接受这个 ID 的连接。
客户端更新带来新版扩展文件后，扩展连上时发现版本号对不上会自己重载一次。

## 多台电脑、多个浏览器

- 每台电脑由 agent 的 `device` 参数选；同一台电脑上每个装了扩展的浏览器配置各自一条链路，
  首次启动生成的实例 id 区分它们（弹窗底部 `id …` 那 8 位）。
- agent 先列出可用的浏览器（Claude 的 `devices` / `browser(action:"browsers")`，Codex 的 `status`，
  dimensio 的 `DeviceInspect status`），再用 `browser` 参数选：实例 id、名字或账号邮箱里的一段，
  只连了一个时 `edge` / `chrome` 也行；不传就是客户端的内置浏览器。

## 授权与不冲突

- **范围开关**（弹窗「agent 可以接手的标签」）：
  - 「全部打开的」（默认）：会话的 `tabs` 会列出你打开着的标签，`tab_select(tab:"t…")` 原地接手——标签不挪、不进组；
    `tab:"current"` = 你此刻正看着的那个。
  - 「只有我分享的」：会话只看得到自己组里的和「Web Bridge」组里的；切到这一档时，已经接手的标签一并收回。
- **会话自己开的标签进自己的标签组**（「Claude · 会话标题」，Codex 绿、Antigravity 黄、dimensio 紫）；
  你把某个标签拖进某个会话的组 = 交给那个会话。
- **「Web Bridge」组 = 分享给所有会话**：范围是「只有我分享的」时，弹窗里有「把这个标签分享给 agent」。
- **一个标签同一时刻只让一个会话附着**：别的会话来抢会被拒，并被告知是谁在用。
- 收回：把标签从会话的组里拖走，或在弹窗里点「收回这个标签」。agent 只关它自己开的标签，你的标签它只能断开、关不了。
- 别的会话的组、浏览器自己的页面（设置、扩展商店）、无痕窗口，会话一概碰不到。
- 操作中：组标题变红「· 操作中」，页面四边亮起朱色光，底部「Claude 正在操作此页 · 停止」。
- **叫停**：页面上的「停止」、弹窗里会话行的「停止」/「全部停止」、浏览器顶部调试提示条上的「取消」。
  被叫停的会话 10 分钟内再来会被拒，并被要求先问你。
- 不改你窗口的尺寸（`resize` 会被拒——测响应式用内置浏览器）。

## 标签组的清理

- 会话 30 分钟没动它的浏览器：它的组折叠起来（你正看着组里的标签时不折）。
- 会话结束（删除 / 归档，由服务端对账后经客户端通知），或闲置满 24 小时：组收掉——agent 开的标签关掉，
  你拖进去的只移出组；某个窗口此刻正显示着的那个标签不关，只移出组。
- 弹窗里会话行的「关闭」立刻收掉那个会话的组；「关闭闲置会话的标签组」收掉所有此刻没在操作的。
- 组的登记存在扩展的本地存储里，浏览器重启、扩展重载后按标题认回原来的组，闲置时间接着算。
  1.0 留下的旧组没有登记：升级后的第一次启动按标题收编，同样折叠、24 小时后收掉。

## 机制

```
各 agent 的设备浏览器工具（browser 参数选浏览器）
  └─ 设备通道 op=browser → 桌面客户端 runDeviceBrowser
       └─ src/runtime/web-bridge.mjs  ws://127.0.0.1:47821/web-bridge（只认本扩展的 Origin）
            └─ cdp.mjs attachWebBridge：频道就是 WebSocket 形状的对象，browser-actions.mjs 原样跑
                 └─ background.js  chrome.debugger → 标签页；chrome.tabs / tabGroups → 模拟 Target 域；overlay.js
```
