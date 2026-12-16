// 壳自带本地页面（boot.html / connect.html / server-setup.html / console.html）的界面语言：
// 简体中文（默认）/ English。机制见 i18n.cjs 顶部——这里是页面侧的一半：页面是沙箱渲染进程，
// 读不到 i18n.cjs，所以自带一份小字典（键 = 中文原文；与 i18n-en.cjs / 网页字典同一个中文键时英文一致）。
// 术语与文风跟网页端 GLOSSARY.md（sentence case、弯引号 ’ “ ”、单字符 …、Couldn’t / Can’t）。
//
// 页面 <head> 里 <script src="page-i18n.js"></script>，之后全局 PageI18n（下称 L）：
//   静态文案   元素加 data-i18n：键 = 元素原始 innerHTML（空白归一），英文值可带同样的内联标记（<b> <br> <code>）；
//              属性加 data-i18n-attr="aria-label title"：键 = 属性原值。L.apply() 统一换（页面脚本开头调一次）。
//   动态文案   L.text(el, '中文 {x}', { x })   记下键，切语言时就地重渲染；
//              L.textTr(el, msg)               运行时才知道的文案（agent 模块抛的中文报错），按模板匹配翻；
//              L.textRaw(el, s)                主进程已按当前语言翻好的现成文案，原样显示、不再重渲染；
//              L.T('中文', params) / L.tr(msg) 一次性取字符串；L.N('中文') 只标记「这是字典键」，原样返回。
//   中文       绝不改 DOM（逐字保持原样）；从英文切回中文时还原首次记下的原始 innerHTML / 属性。
//   语言       以 BridgeDesktop.i18n.lang() 为准；没有壳（静态预览）读 ?lang=。
//              L.set('en') 就地重渲染 + 经 BridgeDesktop.setLang 持久化（写壳的 client.json、托盘跟着变）；
//              别处改了语言（网页设置页、别的窗口）经 BridgeDesktop.i18n.onChange 进来，同样就地重渲染。
//              L.onChange(fn) 给页面挂自己的重渲染（console.html 的整表 innerHTML）。
//   切换器     L.mountToggle(host) 挂「简体中文 / English」分段按钮（设置向导首屏用）。
// 完整性（每个键都有英文、占位符一致、页面里没漏包的中文）由 page-i18n.test.cjs 把关。

(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else root.PageI18n = api;
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  const EN = Object.freeze({
    // —— 通用 ——
    '语言': 'Language',
    '取消': 'Cancel',
    '返回': 'Back',
    '继续': 'Continue',
    '复制': 'Copy',
    '已复制': 'Copied',
    '关闭': 'Close',
    '刷新': 'Refresh',
    '打开日志位置': 'Show logs',
    '启动失败': 'Couldn’t start',
    '重试启动': 'Try again',
    '正在启动本地运行时…': 'Starting the local runtime…',
    '正在重新启动本地运行时…': 'Restarting the local runtime…',

    // —— boot.html（启动页）——
    'bridge-client': 'The Bridge',
    '正在启动本地运行时': 'Starting the local runtime…',
    '服务控制台': 'Admin console',
    '重新启动': 'Restart',
    '修改设置': 'Change settings',

    // —— server-setup.html（本机服务端设置向导 / 「访问信息」）——
    '设置本机服务端': 'Set up the local server',
    '本机服务端': 'Local server',
    '重新配置本机服务端': 'Reconfigure the local server',
    '本机服务端 · 访问信息': 'Local server · Access details',
    '{n} / 4': '{n} / 4',
    '将此电脑用作 Bridge 服务器': 'Use this computer as your Bridge server',
    'Claude 在此电脑上运行。手机、平板和其他电脑连接后，将使用此电脑上的会话与文件。':
      'Claude runs on this computer. Phones, tablets, and other computers connect to it and use the sessions and files here.',
    '此电脑作为服务器': 'This computer is the server',
    '关闭窗口后，服务将在系统托盘中继续运行；在托盘菜单中选择「退出」可停止服务。':
      'Closing the window doesn’t stop the server. It keeps running in the system tray. To stop it, choose “Quit” from the tray menu.',
    '同时登记为你的设备': 'Also registered as one of your devices',
    '此电脑将自动登记为你的设备。默认情况下，agent 仅可查看屏幕，执行操作前需经你确认；可随时在系统托盘中更改。':
      'This computer is registered as your device automatically. By default, agents can only view the screen and must ask before taking any action. You can change this anytime in the system tray.',
    '所需准备': 'What you need',
    '工作空间与 Claude 账号。扩展、公网访问与多用户可稍后在设置中配置。':
      'A workspace and a Claude account. Extensions, public access, and multiple users can be set up later in Settings.',
    '开始设置': 'Get started',
    '改为连接已有服务器': 'Connect to an existing server instead',
    '基础设置': 'Basic settings',
    '工作空间是 agent 执行任务的根目录。以下设置稍后均可更改。': 'The workspace is the root folder agents work in. You can change these settings later.',
    '工作空间': 'Workspace',
    '工作空间目录': 'Workspace folder',
    '选择…': 'Choose…',
    '连接范围': 'Who can connect',
    '同一网络的设备': 'Devices on the same network',
    '仅此电脑': 'This computer only',
    '端口': 'Port',
    '服务端口': 'Server port',
    '仅此电脑可访问。如需从手机连接，请修改此项或在下一步开启公网访问。':
      'Only this computer can access it. To connect from a phone, change this setting or turn on public access in the next step.',
    '同一网络中的手机可访问 {url}（{nic}）': 'Phones on the same network can open {url} ({nic})',
    '此电脑当前未连接局域网；连接后，同一网络中的设备即可访问。':
      'This computer isn’t on a local network right now. Once it is, devices on the same network can connect.',
    '正在检查…': 'Checking…',
    '端口可用': 'Available',
    '本机服务端正在使用': 'In use by this local server',
    '此电脑上的另一个 Bridge 服务端正在使用此端口': 'Another Bridge server on this computer is using this port',
    '已被其他程序占用': 'Already in use by another app',
    '改用 {port}': 'Use {port}',
    '工作空间需填写绝对路径，例如：D:\\bridge-vault。': 'Enter an absolute workspace path, for example D:\\bridge-vault.',
    '工作空间不能是整个磁盘，请选择文件夹，例如：D:\\bridge-vault。': 'The workspace can’t be an entire drive. Choose a folder, for example D:\\bridge-vault.',
    '端口需在 1024–65535 之间。': 'The port must be between 1024 and 65535.',
    '端口 {port} 已被占用，请更换端口，例如：{suggest}。': 'Port {port} is already in use. Choose another port, for example {suggest}.',
    '端口 {port} 已被占用，请更换端口。': 'Port {port} is already in use. Choose another port.',
    '接入 Claude': 'Connect Claude',
    '可使用 Claude 订阅（Pro / Max）令牌或 Anthropic API Key（按用量计费）。如暂无凭据，可跳过此步骤。':
      'Use either a Claude subscription (Pro or Max) token or an Anthropic API key (billed by usage). If you don’t have one yet, you can skip this step.',
    '订阅令牌': 'Subscription token',
    'API Key': 'API key',
    'Claude 订阅令牌': 'Claude subscription token',
    'Anthropic API Key': 'Anthropic API key',
    '在任一已登录 Claude 的电脑上运行 <code>claude setup-token</code>，并粘贴生成的完整令牌。此电脑无需安装 Claude。':
      'On any computer signed in to Claude, run <code>claude setup-token</code> and paste the full token it generates. Claude doesn’t need to be installed on this computer.',
    '复制命令': 'Copy command',
    '在 Anthropic 控制台中创建。设置 API Key 后，订阅账号池中的令牌将不再生效。':
      'Create one in the Anthropic Console. While an API key is set, tokens in the subscription account pool aren’t used.',
    '打开 Anthropic 控制台': 'Open the Anthropic Console',
    '可跳过此步骤，稍后在 Bridge 的「设置 › Claude › 订阅账号池」中添加。':
      'You can skip this step and add one later in The Bridge under Settings → Claude → Subscription account pool.',
    '当前使用 Anthropic API Key（尾号 {tail}）。留空则保持不变。': 'Currently using an Anthropic API key (ending in {tail}). Leave this blank to keep it.',
    '订阅账号池中已有 {n} 个令牌，当前使用「{label}」。留空则保持不变。': { one: 'The subscription account pool has {n} token, and “{label}” is in use. Leave this blank to keep it.', other: 'The subscription account pool has {n} tokens, and “{label}” is in use. Leave this blank to keep it.' },
    '此电脑已登录 Claude Code，留空时将使用该账号。':
      'Claude Code is signed in on this computer. If left blank, that account is used.',
    '这是 API Key，不是订阅令牌。请切换到「API Key」后填写。': 'That’s an API key, not a subscription token. Switch to “API key” and paste it there.',
    '订阅令牌格式无效，应以 sk-ant-oat01- 开头（由 claude setup-token 生成）。':
      'This isn’t a valid subscription token. It should start with sk-ant-oat01- (generated by claude setup-token).',
    '这是订阅令牌，不是 API Key。请切换到「订阅令牌」后填写。': 'That’s a subscription token, not an API key. Switch to “Subscription token” and paste it there.',
    'Anthropic API Key 格式无效，应以 sk-ant-api 开头。': 'This isn’t a valid Anthropic API key. It should start with sk-ant-api.',
    '暂时跳过': 'Skip for now',
    '保存并启动': 'Save and start',
    '保存并重启服务': 'Save and restart the server',
    '正在验证…': 'Verifying…',
    'Anthropic 未接受此凭据': 'Anthropic didn’t accept this credential',
    'Anthropic 未接受此令牌（HTTP {status}）': 'Anthropic didn’t accept this token (HTTP {status})',
    '无法在线验证 Claude 凭据（{reason}），已保存。进入 Bridge 后可发送一条消息测试；如无法使用，请在「设置 › Claude」中修改。':
      'Couldn’t verify the Claude credential online ({reason}). It has been saved. Send a message in The Bridge to test it; if it doesn’t work, change it in Settings › Claude.',
    '外出时使用': 'Use it when you’re away',
    '开启公网访问后，手机可从任意网络连接此电脑；关闭时仅限同一网络使用。':
      'With public access on, your phone can reach this computer from any network. With it off, it works only on the same network.',
    '写入配置': 'Save settings',
    '启动本机服务端': 'Start the local server',
    '正在启动本机服务端…': 'Starting the local server…',
    '本机服务端已启动': 'Local server started',
    '本机服务端启动失败': 'Couldn’t start the local server',
    '就绪': 'Ready',
    '返回修改': 'Go back and edit',
    '正在重新启动…': 'Restarting…',
    '公网访问': 'Public access',
    '临时地址': 'Temporary URL',
    '无需注册，即可获得 https://….trycloudflare.com 地址。服务端每次重启后地址都会变更。':
      'Get an https://….trycloudflare.com URL right away, no sign-up needed. The URL changes every time the server restarts.',
    '自有域名（Cloudflare 隧道）': 'Your own domain (Cloudflare Tunnel)',
    '地址固定，需要托管在 Cloudflare 的域名。': 'Fixed URL. Requires a domain hosted on Cloudflare.',
    '在 Cloudflare 控制台「Zero Trust › Networks › Tunnels」中新建隧道，并将令牌粘贴到上方；然后为其添加 Public Hostname，服务填写 http://localhost:{port}。公网地址为选填项。':
      'In the Cloudflare dashboard, create a tunnel under Zero Trust → Networks → Tunnels and paste its token above. Then add a Public Hostname with the service set to http://localhost:{port}. The public URL is optional.',
    '隧道令牌': 'Tunnel token',
    '对外地址': 'Public URL',
    '已有反向代理': 'Existing reverse proxy',
    '已通过 Nginx、Caddy 等将域名转发到此电脑的 {port} 端口。': 'Nginx, Caddy, or a similar proxy already forwards your domain to port {port} on this computer.',
    '暂不开启': 'Not now',
    '仅在此电脑与同一网络中使用。可随时在服务端控制台的「公网访问」中开启。':
      'Use it only on this computer and the same network. You can turn it on anytime under “Public access” in the admin console.',
    '跳过': 'Skip',
    '正在启动…': 'Starting…',
    '正在处理…': 'Working…',
    '完成': 'Done',
    '保存': 'Save',
    '开启临时地址': 'Get a temporary URL',
    '关闭公网访问': 'Turn off public access',
    '请先粘贴隧道令牌': 'Paste the tunnel token first',
    '请先填写对外地址': 'Enter the public URL first',
    '临时地址已开启': 'Temporary URL is on',
    '公网地址可访问': 'Public URL is reachable',
    '已连接 Cloudflare': 'Connected to Cloudflare',
    '未连接': 'Not connected',
    '未开启': 'Off',
    '当前版本的客户端不支持在此设置公网访问': 'This version of the app can’t set up public access here',
    '本机服务端已就绪': 'Your local server is ready',
    '访问信息': 'Access details',
    // 「手机扫码连接」（S1-2，与网页字典 web/src/i18n/en/pairing.js 同一个中文键时英文一致）
    '手机扫码连接': 'Connect a phone',
    '配对码': 'Pairing code',
    '换一个': 'New code',
    '更换': 'Change',
    '连接其他设备': 'Connect another',
    '撤销连接': 'Revoke connection',
    '在手机 App 首屏点击「扫码连接」并扫描此二维码，将以管理员身份登录；未安装 App 时，用相机扫描可打开网页版。二维码 3 分钟内有效且仅可使用一次，请仅用本人手机扫描。':
      'On the phone app’s first screen, tap “Scan to connect” and scan this code to sign in as admin. Without the app, scanning with the camera opens the web version. The code is valid for 3 minutes and works only once. Scan it only with your own phone.',
    '正在生成二维码…': 'Generating QR code…',
    '{t} 后刷新': 'Refreshes in {t}',
    '已连接：{device}': 'Connected: {device}',
    '未知设备': 'Unknown device',
    '已撤销此连接': 'Connection revoked',
    '二维码已过期，请点击「换一个」': 'QR code expired. Click “New code”.',
    '生成二维码失败': 'Couldn’t generate QR code',
    '此服务器仅允许本机访问，手机无法连接。请开启公网访问或允许局域网连接后，再生成二维码。': 'This server only accepts connections from this computer, so phones can’t reach it. Turn on public access or allow LAN connections, then show the code again.',
    '手机将连接到 {host}': 'The phone will connect to {host}',
    '配对码生成过于频繁，请稍后重试': 'Pairing codes are being created too often. Try again later.',
    '配对请求过多，请稍后重试': 'Too many pairing requests. Try again later.',
    '如需撤销该设备的登录，请在控制台的「管理员登录」或「设备」中吊销。': 'To revoke that device’s sign-in, go to “Admin sign-in” or “Devices” in the admin console.',
    '本次配对已无法撤销。请在「管理员登录」或「设备」中吊销该设备。': 'This pairing can no longer be revoked. Revoke that device in “Admin sign-in” or “Devices”.',
    '访问令牌': 'Access token',
    '显示': 'Show',
    '隐藏': 'Hide',
    '手机和其他电脑首次登录时使用（在登录框中选择「用访问令牌登录」）。可随时在系统托盘「本机服务端 › 访问信息」中再次查看。':
      'Phones and other computers use it the first time they sign in (choose “Sign in with access token”). You can see it again anytime in the system tray under Local server → Access details.',
    '地址': 'Addresses',
    '局域网 · {nic}': 'Local network · {nic}',
    '公网': 'Internet',
    '公网 · 临时地址': 'Internet · Temporary URL',
    '另有 {n} 个地址': { one: '{n} more address', other: '{n} more addresses' },
    '开启公网访问': 'Turn on public access',
    '更改公网访问': 'Change public access',
    '外出时也可从手机连接此电脑': 'Reach this computer from your phone when you’re away',
    '仅允许此电脑连接，同一网络中的手机也无法访问。如需更改，请在系统托盘中选择「本机服务端 › 重新配置…」。':
      'Only this computer can connect, so phones can’t open it even on the same network. To change this, use Local server → Reconfigure… in the system tray.',
    '此电脑当前未连接局域网，仅本机地址可用。': 'This computer isn’t on a local network right now, so only the address on this computer works.',
    '接下来': 'Next steps',
    '手机': 'Phone',
    '在浏览器中打开上方地址并使用访问令牌登录，也可安装 Android App。': 'Open an address above in the browser and sign in with the access token, or install the Android app.',
    '在浏览器中打开上方地址并使用访问令牌登录。如需安装 Android App，请在手机浏览器中打开 {url}。': 'Open an address above in the browser and sign in with the access token. To install the Android app, open {url} in your phone’s browser.',
    '复制下载地址': 'Copy download link',
    '其他电脑': 'Other computers',
    '安装桌面客户端，首次打开时选择「连接已有的服务器」。': 'Install the desktop app and choose “Connect to an existing server” the first time you open it.',
    '下载客户端': 'Get the desktop app',
    '开机自动启动': 'Run on startup',
    '登录 Windows 后在系统托盘中启动，服务随之启动；未登录 Windows 时服务不运行。关闭后，更新不会重新开启此项。':
      'Starts in the system tray when you sign in to Windows, and the server starts with it. The server doesn’t run while no one is signed in. If you turn this off, updates won’t turn it back on.',
    '插电时保持在线': 'Stay online when plugged in',
    '接通电源时不会因闲置而睡眠，屏幕照常关闭': 'Won’t sleep when idle while plugged in; the screen still turns off',
    '使用电池时照常睡眠，接通电源后恢复保持在线': 'On battery: sleeps as usual; stays online again once plugged in',
    '关闭时，电脑将在插电闲置 {n} 分钟后进入睡眠': { one: 'Off: plugged in, this computer sleeps after {n} minute idle', other: 'Off: plugged in, this computer sleeps after {n} minutes idle' },
    '关闭时，电源计划已设为不自动睡眠': 'Off: your power plan already keeps this computer from sleeping',
    '关闭时，电脑按电源计划进入睡眠': 'Off: this computer sleeps according to its power plan',
    '此电脑的 agent 权限': 'Agent access to this computer',
    '默认为「观察」模式：agent 可查看屏幕，执行操作前需经你确认。可随时在托盘中更改。':
      'Defaults to Observe: agents can see the screen and ask before doing anything. You can change this anytime in the system tray.',
    '扩展': 'Extensions',
    'Codex、Gemini 与 dimensio 可在「扩展中心 › 功能扩展」中安装；dimensio 的 API Key 在其设置中填写。':
      'Install Codex, Gemini, and dimensio in Extensions → Modules. Enter dimensio’s API keys in its own settings.',
    'Claude 尚未配置认证': 'Claude isn’t set up yet',
    '进入 Bridge 后，在「设置 › Claude › 订阅账号池」中添加令牌；添加前 Claude 无法发送消息。':
      'In The Bridge, add a token in Settings → Claude → Subscription account pool. Until then, Claude can’t send messages.',
    '如果手机无法打开局域网地址，请检查 Windows 防火墙是否已在专用网络中允许 node.exe。':
      'If your phone can’t open the LAN address, check that Windows Firewall allows node.exe on private networks.',
    '进入 Bridge': 'Open The Bridge',
    '重新配置…': 'Reconfigure…',
    // client/agent/server-setup.mjs 写配置前校验抛的中文（经 IPC 原样到页面，tr() 按模板翻）
    '工作空间不能位于系统目录中：{path}': 'The workspace can’t be in a system folder: {path}',
    '无法创建或写入工作空间：{path}（{error}）': 'Couldn’t create or write to the workspace: {path} ({error})',
    // 服务端 runtime/public-access.mjs 原样返回的提示 / 报错（英文与网页 web/src/i18n/en/admin-console.js 一致）
    '正在下载 cloudflared {version}（{pct}%）…': 'Downloading cloudflared {version} ({pct}%)…',
    '此服务器的隧道由{label}托管，不会在此另行启动隧道。': 'This server’s tunnel is managed by {label}, so no extra tunnel is started here.',
    '本机脚本（admin.ps1 / task-tunnel.vbs）': 'local scripts (admin.ps1 / task-tunnel.vbs)',
    '系统服务 {name}': 'the {name} system service',
    'cloudflared 的 Windows 服务': 'the cloudflared Windows service',
    '缺少 cloudflared。': 'cloudflared is missing.',
    '请填写对外地址，并将反向代理或域名指向本机 {port} 端口。': 'Enter your public URL, and point a reverse proxy or domain to port {port} on this machine.',
    '隧道令牌无效。请在 Cloudflare 控制台重新复制该隧道的令牌，粘贴后保存。': 'The tunnel token isn’t valid. Copy the tunnel’s token again from the Cloudflare dashboard, paste it, and save.',
    '向 Cloudflare 申请临时地址失败（请求受限或无法连接 Cloudflare），将自动重试。如持续失败，请改用自有域名（命名隧道）。': 'Couldn’t get a temporary URL from Cloudflare (rate-limited or Cloudflare unreachable). It retries automatically. If it keeps failing, switch to your own domain (named tunnel).',
    '无法连接 Cloudflare 边缘节点。可能是防火墙拦截了出站 7844 端口，或代理软件的 fake-ip 模式劫持了 DNS。如为后者，请将 cloudflared 设为直连。': 'Can’t reach Cloudflare’s edge. A firewall may be blocking outbound port 7844, or a proxy app’s fake-ip mode may be hijacking DNS. If it’s the proxy, set cloudflared to connect directly.',
    '正在向 Cloudflare 申请临时地址（通常 10–30 秒）…': 'Requesting a temporary URL from Cloudflare (usually 10–30 seconds)…',
    '正在连接 Cloudflare 命名隧道…': 'Connecting the Cloudflare named tunnel…',
    '快速隧道连接失败，正在自动重试。': 'The quick tunnel didn’t connect. Retrying automatically.',
    '临时地址无需注册即可使用，但服务端或隧道每次重启后地址都会变化，需在手机 App 中同步修改。长期使用建议绑定自有域名（命名隧道）。': 'The temporary URL works without signing up, but it changes every time the server or tunnel restarts (update it in the phone app too). For long-term use, connect your own domain (named tunnel).',
    '此服务器无法经公网访问 {url}（{error}）。此服务器运行代理软件（fake-ip / TUN）或 DNS 尚未更新时常出现此情况，外部设备通常仍可访问，可使用手机移动网络验证。仅当 Cloudflare 报告未找到该隧道时，地址才会自动更换。': 'This server can’t reach {url} over the internet ({error}). This is common when a proxy app (fake-ip / TUN) is running on the server or DNS hasn’t updated yet. Other devices can usually still open it; try it on mobile data. The URL changes automatically only when Cloudflare reports that the tunnel can’t be found.',
    '已连接 Cloudflare，但尚未获取对外地址。请在 Cloudflare 控制台为该隧道添加 Public Hostname（服务填写 http://localhost:{port}），或在此处填写对外地址。': 'Connected to Cloudflare, but the public URL isn’t known yet. Add a Public Hostname to this tunnel in the Cloudflare dashboard (service: http://localhost:{port}), or enter the public URL here.',
    '隧道已连接 Cloudflare，但无法经公网访问 {url}。请检查 Cloudflare 控制台中该隧道的 Public Hostname 是否指向 http://localhost:{port}。': 'The tunnel is connected to Cloudflare, but {url} doesn’t open from the internet. Check that the tunnel’s Public Hostname in the Cloudflare dashboard points to http://localhost:{port}.',
    '当前系统（{platform}/{arch}）没有可自动下载的 cloudflared。请自行安装 cloudflared 并添加到 PATH，然后点击「重新启动」。': 'No cloudflared download is available for this system ({platform}/{arch}). Install cloudflared and add it to PATH, then select “Restart”.',
    '下载 cloudflared 失败：{error}。请自行安装 cloudflared 并添加到 PATH 或放到 {dir}，然后点击「重新启动」。': 'Couldn’t download cloudflared: {error}. Install cloudflared and add it to PATH or place it at {dir}, then select “Restart”.',
    '当前为无访问令牌的本机调试实例，无法开启公网访问。': 'This is a local debug instance without an access token, so it can’t be made public.',
    '当前为无访问令牌的本机调试实例，无法开启公网访问': 'This is a local debug instance without an access token, so it can’t be made public',
    '服务端尚未就绪，请稍后重试。': 'The server isn’t ready yet. Try again in a moment.',
    '服务端尚未就绪，请稍后重试': 'The server isn’t ready yet. Try again in a moment',
    '此服务器的隧道由{label}托管，无法在此启动隧道': 'This server’s tunnel is managed by {label}, so a tunnel can’t be started here',
    '无法识别隧道令牌。请在 Cloudflare 控制台「Zero Trust › Networks › Tunnels」中复制该隧道的令牌（以 eyJ 开头，也可粘贴完整安装命令）。': 'Unrecognized tunnel token. Copy the tunnel’s token from Zero Trust → Networks → Tunnels in the Cloudflare dashboard (it starts with eyJ; you can also paste the full install command).',
    '对外地址无效，格式应为 https://bridge.example.com': 'Invalid public URL. Use a format like https://bridge.example.com',
    '使用命名隧道需先粘贴隧道令牌': 'Paste the tunnel token first for a named tunnel',
    '请填写对外地址，例如：https://bridge.example.com': 'Enter the public URL, such as https://bridge.example.com',
    '未开启公网访问': 'Public access is off',
    '无法启动新隧道，原隧道仍在运行': 'Couldn’t start the new tunnel. The previous tunnel is still running.',
    '隧道令牌无效，原隧道仍在运行': 'The tunnel token isn’t valid. The previous tunnel is still running.',
    '新隧道未能在限定时间内连接 Cloudflare，原隧道仍在运行（详见下方日志）': 'The new tunnel didn’t connect to Cloudflare in time. The previous tunnel is still running (see the log below).',
    '无法启动新隧道，且原隧道意外退出，正在按原设置重新启动': 'Couldn’t start the new tunnel, and the previous tunnel also exited unexpectedly. Restarting it with the previous settings.',
    '新隧道未能在限定时间内连接 Cloudflare，且原隧道意外退出，正在按原设置重新启动（详见下方日志）': 'The new tunnel didn’t connect to Cloudflare in time, and the previous tunnel also exited unexpectedly. Restarting it with the previous settings (see the log below).',

    // —— console.html（壳原生服务控制台；与网页 SaControl 同概念处英文一致）——
    'Bridge 服务控制台': 'Bridge admin console',
    '正在查看服务状态…': 'Checking service status…',
    '进程': 'Processes',
    '开机自启': 'Run on startup',
    '日志': 'Logs',
    '正在读取…': 'Loading…',
    '位置': 'Locations',
    '服务离线时自动打开此窗口': 'Open this window when the service goes offline',
    '返回应用': 'Back to app',
    '{n} 秒': '{n} sec',
    '{n} 分钟': '{n} min',
    '{n} 小时': '{n} hr',
    '{h} 小时 {m} 分钟': '{h} hr {m} min',
    '{n} 天': { one: '{n} day', other: '{n} days' },
    '{n} 天 {h} 小时': { one: '{n} day {h} hr', other: '{n} days {h} hr' },
    '启动': 'Start',
    '停止': 'Stop',
    '重启': 'Restart',
    '安装自启': 'Add to startup',
    '移除自启': 'Remove from startup',
    // 「登录时自动拉起」那一行的按钮：行名已经说明是开机自启，英文用短词，给右边的 ✓/✗ 清单留地方
    'admin::安装自启': 'Install',
    'admin::移除自启': 'Remove',
    'Bridge 服务': 'Bridge service',
    'Cloudflare 隧道': 'Cloudflare Tunnel',
    '看门狗': 'Watchdog',
    '服务与隧道': 'Service and tunnel',
    '端口已被 {name}（PID {pid}）占用': 'Port in use by {name} (PID {pid})',
    '其他程序': 'another app',
    '已运行 {t}': 'Up {t}',
    '无响应': 'Not responding',
    '端口被占用': 'Port in use',
    '运行中': 'Running',
    '已停止': 'Stopped',
    '全部重启': 'Restart both',
    'Bridge 服务运行中': 'The Bridge service is running',
    'Bridge 进程运行中，但无响应': 'The Bridge process is up but not responding',
    'Bridge 服务已停止': 'The Bridge service is stopped',
    '本地运行时': 'Local runtime',
    '{url}　·　{where}': '{url} · {where}',
    '{url}　·　{where}　·　admin.ps1：{error}': '{url} · {where} · admin.ps1: {error}',
    '此电脑上未找到 admin.ps1，仅可启动服务；如需停止或重启，请在 Bridge 工程中操作。':
      'admin.ps1 isn’t on this computer, so this app can only start the service. Stop or restart it from the Bridge project.',
    '重启服务仅重启 node 进程，不影响隧道与公网地址。重启隧道将更换 trycloudflare 地址，固定域名不受影响。':
      'Restarting the service only restarts the node process. The tunnel and public URL stay the same. Restarting the tunnel assigns a new trycloudflare URL. Fixed domains aren’t affected.',
    '本地运行时由此应用托管，退出应用后服务也将停止。': 'This app runs the local runtime itself. Quitting the app stops the service too.',
    '登录时自动启动': 'Start at sign-in',
    '服务 {server} · 隧道 {tunnel} · 看门狗 {watchdog}': 'Service {server} · Tunnel {tunnel} · Watchdog {watchdog}',
    'Bridge 工程': 'Bridge project',
    '桌面客户端日志': 'Desktop app log',
    '服务输出日志': 'Service output log',
    '维护脚本': 'Maintenance script',
    '打开位置': 'Show in File Explorer',
    '暂无日志': 'No logs',
    '读取失败：{error}': 'Couldn’t read the log: {error}',
    '（空）': '(Empty)',
    '读取状态失败：{error}': 'Couldn’t read the status: {error}',
    '失败：{error}': 'Failed: {error}',
    '未知错误': 'Unknown error',
    '服务尚未启动，应用将显示离线缓存': 'The service isn’t running yet. The app will show its offline copy.',
    '请在 Bridge 桌面客户端中打开此页面': 'Open this page in The Bridge desktop app',
    // 动作进行中 / 完成的 toast：「正在 / 已」+ 动作 + 对象拼成整句当键（对象以拉丁字母开头时前面空一格），英文逐句写
    '正在启动 Bridge 服务…': 'Starting the Bridge service…',
    '正在停止 Bridge 服务…': 'Stopping the Bridge service…',
    '正在重启 Bridge 服务…': 'Restarting the Bridge service…',
    '正在启动 Cloudflare 隧道…': 'Starting Cloudflare Tunnel…',
    '正在停止 Cloudflare 隧道…': 'Stopping Cloudflare Tunnel…',
    '正在重启 Cloudflare 隧道…': 'Restarting Cloudflare Tunnel…',
    '正在启动看门狗…': 'Starting the watchdog…',
    '正在停止看门狗…': 'Stopping the watchdog…',
    '正在重启看门狗…': 'Restarting the watchdog…',
    '正在重启服务与隧道…': 'Restarting the service and tunnel…',
    '正在安装自启…': 'Adding to startup…',
    '正在移除自启…': 'Removing from startup…',
    '已启动 Bridge 服务': 'Bridge service started',
    '已停止 Bridge 服务': 'Bridge service stopped',
    '已重启 Bridge 服务': 'Bridge service restarted',
    '已启动 Cloudflare 隧道': 'Cloudflare Tunnel started',
    '已停止 Cloudflare 隧道': 'Cloudflare Tunnel stopped',
    '已重启 Cloudflare 隧道': 'Cloudflare Tunnel restarted',
    '已启动看门狗': 'Watchdog started',
    '已停止看门狗': 'Watchdog stopped',
    '已重启看门狗': 'Watchdog restarted',
    '已重启服务与隧道': 'Service and tunnel restarted',
    '已安装自启': 'Added to startup',
    '已移除自启': 'Removed from startup',
    // 浏览器 mock（console.html?mock=…，只在 http 预览里出现）
    '桌面客户端': 'Desktop app',
    'Bridge 输出': 'Bridge output',
    '停止 Bridge 服务？': 'Stop the Bridge service?',
    '手机与网页端将立即断开连接。': 'Phones and web clients will disconnect immediately.',

    // —— connect.html（连接服务器）/ 启动页新文案 ——
    '正在连接服务器…': 'Connecting to the server…',
    '正在准备…': 'Getting ready…',
    '切换服务器': 'Switch server',
    '重试': 'Try again',
    '正在重新连接…': 'Reconnecting…',
    '连接 Bridge 服务器': 'Connect to a Bridge server',
    '连接 Bridge': 'Connect to The Bridge',
    'Claude 运行于服务器。登录后，此电脑将注册为你的设备；经你允许，服务器上的 Claude 可查看屏幕并操作此电脑。':
      'Claude runs on a server. After you sign in, this computer registers as one of your devices, so Claude on the server can see the screen and use it when you allow it.',
    '连接已有的服务器': 'Connect to an existing server',
    '服务器位于 VPS 或其他电脑上。': 'Your server is on a VPS or another computer.',
    'Claude 跑在服务器上；这台 Mac 只负责连上去用，登录后会登记成你的一台设备。':
      'Claude runs on a server. This Mac just connects to it, and registers as one of your devices after you sign in.',
    '服务器在局域网里的另一台电脑或 VPS 上。': 'Your server is on another computer on your network, or on a VPS.',
    '服务器地址': 'Server address',
    '连接': 'Connect',
    '公网地址使用 https，局域网 IP 与 localhost 使用 http；未填写协议时将自动补全。':
      'Public addresses use https, and LAN IPs and localhost use http. The protocol is added automatically if omitted.',
    '将此电脑用作服务器': 'Use this computer as the server',
    'Claude 在此电脑上运行，手机与其他电脑可远程连接。设置工作空间与 Claude 账号后即可使用。':
      'Claude runs on this computer, and your phone and other computers connect to it. Set up a workspace and a Claude account to get started.',
    '继续使用此电脑': 'Keep using this computer',
    '继续设置': 'Continue setup',
    '暂无服务器': 'No server yet',
    '此电脑也可用作服务器：重新运行安装包，并将安装类型选为<b>「桌面客户端 + 本机服务端」</b>，现有设置将保留。安装后，此处将显示「将此电脑用作服务器」。':
      'This computer can be the server too. Run the installer again and choose <b>Desktop app + local server</b>. Your settings are kept. After that, “Use this computer as the server” appears here.',
    '下载安装包': 'Download the installer',
    '正在连接…': 'Connecting…',
    '连接失败': 'Couldn’t connect',
    '请输入服务器地址': 'Enter the server address',

    // —— server-setup.html 引导重做（11-27）：你好 → 分页 → 出门在外 → 手机；重新配置；访问信息 ——
    '设置 Bridge': 'Set up The Bridge',
    '欢迎': 'Welcome',
    '分页': 'Pages',
    '随时随地访问电脑上的 agent': 'Access your computer’s agents from anywhere',
    'Claude Code、Codex 与 Antigravity 运行于你的电脑上；<br>可通过手机、平板或其他电脑查看进度并继续对话。':
      'Claude Code, Codex, and Antigravity run on your own computer.<br>Use your phone, tablet, or another computer to follow their progress and continue the conversation.',
    'agent 运行于此电脑。首次使用 Bridge 时推荐选择此项。': 'Agents run on this computer. Recommended if you’re new to The Bridge.',
    '本机服务端已设置完成。': 'The local server is already set up.',
    '此电脑未安装服务端组件。请重新运行安装包，并将安装类型选为「桌面客户端 + 本机服务端」，现有设置将保留。':
      'The server component isn’t installed on this computer. Run the installer again and choose Desktop app + local server. Your settings are kept.',
    '适用于部署在 VPS 或其他电脑上的服务器。': 'Use this for a server on a VPS or another computer.',
    '高级': 'Advanced',
    '保留当前服务器': 'Keep the current server',
    '输入服务器地址。公网地址使用 https，局域网 IP 使用 http；未填写协议时将自动补全。':
      'Enter the server address. Public addresses use https and LAN IPs use http. The protocol is added automatically if omitted.',
    '本机服务端设置': 'Local server settings',
    '端口 {port}': 'Port {port}',
    '同一网络': 'Same network',
    '开机启动': 'Starts at sign-in',
    '不自动启动': 'Doesn’t start at sign-in',
    '同一网络中的手机可访问 {url}': 'Phones on the same network can open {url}',
    '此电脑未连接局域网': 'This computer isn’t connected to a LAN',
    '端口 {port} 已被另一个 Bridge 服务端占用，已自动改用 {next}': 'Port {port} is in use by another Bridge server, so {next} is used instead',
    '端口 {port} 已被其他程序占用，已自动改用 {next}': 'Port {port} is in use by another app, so {next} is used instead',
    '正在重启本机服务端…': 'Restarting the local server…',
    '本机服务端 · {port}': 'Local server · {port}',
    '返回修改端口': 'Go back and change the port',
    '选择要使用的分页': 'Choose pages',
    '选中后逐一登录；暂不配置的可选择「稍后」，之后在设置中完成。':
      'Sign in to each page you select. To set one up later, choose “Later” and finish in Settings.',
    '下一步': 'Next',
    '尚未选择': 'None selected',
    '已就绪 {r} 个 · 未就绪 {l} 个': '{r} ready · {l} not ready',
    '已就绪 {r} 个': '{r} ready',
    'Anthropic 的编程 agent': 'Anthropic’s coding agent',
    'OpenAI 的编程 agent': 'OpenAI’s coding agent',
    'Google 的 agent 平台': 'Google’s agent platform',
    '支持多家模型服务的 agent': 'An agent for multiple model providers',
    '图像、视频、配音与音乐': 'Images, video, voice, and music',
    '使用 {name}': 'Use {name}',
    '无法在此安装': 'Can’t install here',
    '未安装 · {size}': 'Not installed · {size}',
    '未安装': 'Not installed',
    '安装中…': 'Installing…',
    '已安装，正在重启…': 'Installed, restarting…',
    '已安装，重启后可用': 'Installed, ready after a restart',
    '待登录': 'Needs sign-in',
    '已安装': 'Installed',
    '正在登录…': 'Signing in…',
    '可用 · {who}': 'Ready · {who}',
    '可用': 'Ready',
    '稍后配置': 'Later',
    '稍后': 'Later',
    '正在获取状态…': 'Checking status…',
    '本机服务端启动后，可在此安装并登录。': 'After the local server starts, you can install and sign in here.',
    '已连接': 'Connected',
    '当前版本的 Bridge 未包含此扩展': 'This version of The Bridge doesn’t include this extension',
    '无法在此服务器上安装该扩展：{why}。可稍后在「设置 › 扩展」中查看。': 'Can’t install this extension on this server: {why}. Check Settings → Extensions later.',
    '请先安装 Codex 扩展，再使用 ChatGPT 账号登录。': 'Install the Codex extension, then sign in with your ChatGPT account.',
    '请先安装 Antigravity 扩展（不含 agy 程序），再使用 Google 账号登录。': 'Install the Antigravity extension (the agy app itself isn’t included), then sign in with your Google account.',
    '请先安装 dimensio 扩展，再填写模型服务的 API Key。': 'Install the dimensio extension, then enter an API key for a model provider.',
    '请先安装 Media Studio 扩展，再连接 Gemini API Key 或 Google 云。': 'Install the Media Studio extension, then connect a Gemini API key or Google Cloud.',
    '正在安装…': 'Installing…',
    '安装扩展 · {size}': 'Install extension · {size}',
    '安装扩展': 'Install extension',
    '扩展已安装，本机服务端重启后即可使用（约 15 秒）。': 'The extension is installed. The local server needs one restart (about 15 seconds) before you can use it.',
    '重启本机服务端': 'Restart the local server',
    '安装失败': 'Install failed',
    '可使用 Claude 订阅（Pro / Max）令牌或 Anthropic API Key（按用量计费）。': 'Use either a Claude subscription (Pro or Max) token or an Anthropic API key (billed by usage).',
    '改用 API Key 时，本机服务端将重启一次。': 'Switching to an API key restarts the local server once.',
    '使用此账号': 'Use this account',
    '验证': 'Verify',
    '请先填写订阅令牌或 API Key': 'Enter a subscription token or API key first',
    '在线验证失败：{reason}。凭据已保存，可进入 Bridge 后发送一条消息测试。': 'Couldn’t verify online: {reason}. The credential was saved. Send a message in The Bridge to test it.',
    '订阅': 'Subscription',
    '账号池中已有订阅令牌（尾号 {tail}）': 'The account pool has a subscription token (ending in {tail})',
    '当前使用 Anthropic API Key': 'Using an Anthropic API key',
    '订阅令牌已添加到账号池（尾号 {tail}）': 'Subscription token added to the account pool (ending in {tail})',
    '已连接 Anthropic API Key（尾号 {tail}）': 'Anthropic API key connected (ending in {tail})',
    '本机账号': 'This computer',
    '使用此电脑已登录的 Claude Code 账号': 'Using the Claude Code account signed in on this computer',
    '在浏览器中登录 ChatGPT 账号。之后可在设置中添加更多账号轮换使用。': 'Sign in to ChatGPT in your browser. You can add more accounts to rotate in Settings later.',
    '使用 ChatGPT 登录': 'Sign in with ChatGPT',
    '在打开的网页中登录 ChatGPT，然后输入下方的登录码。如无法登录，请先在 ChatGPT「设置 › 安全」中开启「设备码登录」。':
      'Sign in to ChatGPT on the page that opened, then enter the code below. If that doesn’t work, turn on device code sign-in in ChatGPT under Settings → Security first.',
    '正在等待浏览器登录…': 'Waiting for browser sign-in…',
    '打开登录页': 'Open sign-in page',
    '无法获取登录码': 'Couldn’t get a sign-in code',
    '登录码已过期，请重试': 'Sign-in code expired. Try again.',
    '登录失败': 'Sign-in failed',
    '已登录 ChatGPT': 'Signed in to ChatGPT',
    '已登录 ChatGPT（{who}）': 'Signed in to ChatGPT ({who})',
    '在浏览器中登录 Google 账号。之后可在设置中添加更多账号轮换使用。': 'Sign in to Google in your browser. You can add more accounts to rotate in Settings later.',
    '使用 Google 登录': 'Sign in with Google',
    '在打开的网页中登录 Google 账号并授权，然后将浏览器最终跳转的地址或页面上的授权码粘贴到下方。':
      'Sign in to Google on the page that opened and allow access. Then paste the final address from the browser, or the code on the page, below.',
    '回调地址或授权码': 'Callback address or code',
    '重新打开': 'Reopen',
    '无法获取登录地址': 'Couldn’t get a sign-in link',
    '授权已过期，请重试': 'Authorization expired. Try again.',
    '请先粘贴地址或授权码': 'Paste the address or code first',
    '已登录 Google 账号（{who}）': 'Signed in to Google ({who})',
    '此电脑': 'This computer',
    '选择模型服务并填写 API Key。之后可在模型中心添加其他服务。': 'Choose a model provider and enter its API key. You can add more in Model Hub later.',
    '智谱': 'Zhipu',
    '通义千问': 'Qwen',
    '{name} 的 API Key': '{name} API key',
    '请先填写 API Key': 'Enter the API key first',
    '此 API Key 未返回可用的文本模型': 'This key didn’t return any text models',
    '已连接 {name} · {n} 个模型': { one: '{name} connected · {n} model', other: '{name} connected · {n} models' },
    '已连接 {name}': '{name} connected',
    '选择一种连接方式。': 'Choose a way to connect.',
    'Gemini API Key': 'Gemini API key',
    'Google 云（Vertex）': 'Google Cloud (Vertex)',
    '选择 Google 云服务账号的 JSON 密钥文件，项目 ID 将从文件中读取。': 'Choose a Google Cloud service account JSON key file. The project ID is read from the file.',
    '在 Google AI Studio 获取 API Key': 'Get an API key in Google AI Studio',
    '选择 JSON 文件…': 'Choose JSON file…',
    'Google 未接受此凭据': 'Google didn’t accept this credential',
    '媒体服务导入失败': 'Couldn’t import the media service',
    '此文件不是服务账号 JSON': 'That isn’t a service account JSON file',
    '已连接 Gemini API Key（尾号 {tail}）': 'Gemini API key connected (ending in {tail})',
    '已连接 Google 云（{project}）': 'Google Cloud connected ({project})',
    '已连接媒体服务': 'Media service connected',
    '当前版本的客户端不支持在此设置分页': 'This version of the app doesn’t support setting up pages here',
    '手机与此电脑不在同一网络时，需通过公网地址连接。': 'When your phone isn’t on the same network as this computer, it connects through a public URL.',
    '使用临时地址': 'Use a temporary URL',
    '无需注册，即时可用；服务端重启后地址将变更。': 'Works right away with no sign-up. The URL changes when the server restarts.',
    '仅在同一网络使用': 'Same network only',
    '手机需与此电脑处于同一网络才能连接。可随时在设置中开启公网访问。': 'Your phone can connect only on the same network as this computer. You can turn on public access in Settings anytime.',
    '其他方式': 'Other options',
    '地址固定，需要托管在 Cloudflare 的域名。': 'Fixed URL. Requires a domain hosted on Cloudflare.',
    '隧道令牌 eyJ…': 'Tunnel token eyJ…',
    '请将隧道 Public Hostname 的服务设为 http://localhost:{port}。': 'Set the tunnel’s Public Hostname service to http://localhost:{port}.',
    '正在申请地址…': 'Getting a URL…',
    '使用手机扫码': 'Scan with your phone',
    '打开 Bridge App，在首屏点击「扫码连接」。未安装 App 时，可用相机扫码打开网页版。': 'Open The Bridge app and tap “Scan to connect” on the first screen. Without the app, scan with your camera to open the web version.',
    '跳过并进入 Bridge': 'Skip and open The Bridge',
    '配对二维码': 'Pairing QR code',
    '扫码连接': 'Scan to connect',
    '当前版本的服务端不支持扫码连接，请使用下方「访问信息」中的访问令牌登录。': 'This server version doesn’t support scan to connect. Sign in with the access token under “Access details” below.',
    '以成员身份登录 · 刚刚': 'Signed in as a member · just now',
    '以管理员身份登录 · 刚刚': 'Signed in as admin · just now',
    '{t} 后更新配对码，仅可使用一次。请仅用本人手机扫描。': 'Refreshes in {t}. One-time use. Scan only with your own phone.',
    '等待手机扫码': 'Waiting for your phone',
    '令牌与地址': 'Token and addresses',
    '本机服务端尚未配置': 'The local server isn’t set up yet',
    '局域网': 'Local network',
    '安卓 App': 'Android app',
    '安装桌面客户端，首次打开时选择「连接已有的服务器」，并使用访问令牌登录。': 'Install the desktop app, choose “Connect to an existing server” on first launch, and sign in with the access token.',
    '留空则保留当前的 Claude 认证。': 'Leave this blank to keep the current Claude sign-in.',
    '尚未配置 Claude 认证，请输入订阅令牌或 API Key。': 'Claude isn’t set up yet. Enter a subscription token or API key.',
    '访问信息…': 'Access details…',
    '正在重启…': 'Restarting…',
  });

  // ── 取词 ────────────────────────────────────────────────────────────────────
  function fill(s, p) {
    if (!p) return s;
    return String(s).replace(/\{(\w+)\}/g, (m, k) => (p[k] === undefined || p[k] === null ? m : String(p[k])));
  }
  function pick(v, p) {
    if (typeof v === 'string') return v;
    const n = Number(p && (p.n != null ? p.n : p.count));
    return (n === 1 ? v.one : v.other) ?? v.other ?? v.one ?? '';
  }

  function initialLang() {
    try {
      const bd = root.BridgeDesktop;
      const v = bd && bd.i18n && typeof bd.i18n.lang === 'function' ? bd.i18n.lang() : '';
      if (v === 'en' || v === 'zh') return v;
    } catch { /* 老壳没有 i18n 桥 */ }
    try { return new URLSearchParams(root.location.search).get('lang') === 'en' ? 'en' : 'zh'; }
    catch { return 'zh'; }
  }
  let lang = initialLang();

  function T(zh, p) {
    if (lang === 'en' && typeof zh === 'string') {
      const v = EN[zh];
      if (v !== undefined) return fill(pick(v, p), p);
    }
    return fill(zh, p);
  }
  /** 同一句中文在不同语境要不同英文：字典键写 '语境::中文'（语境 id 用 GLOSSARY §1.15 那几个），没有就回落 T()。 */
  function tc(ctx, zh, p) {
    if (lang === 'en') {
      const v = EN[ctx + '::' + zh];
      if (v !== undefined) return fill(pick(v, p), p);
    }
    return T(zh, p);
  }
  /** 只标记「这是字典键」（gettext 的 N_）：原样返回，显示时再 T() / L.text()。 */
  const N = (zh) => zh;

  // 运行时才知道的文案：先整句精确匹配，再把带 {占位} 且字面部分 ≥ 2 个汉字的键当模板匹配，
  // 捕获到的片段再各翻一层（「中继回 401：配对码无效或已过期」两层都翻）。
  const CJK = /[\u3400-\u9fff]/g;
  let templates = null;
  function compileTemplates() {
    templates = [];
    for (const key of Object.keys(EN)) {
      if (!/\{\w+\}/.test(key)) continue;
      const literal = key.replace(/\{\w+\}/g, '');
      if ((literal.match(CJK) || []).length < 2) continue;
      const names = [];
      const src = key.split(/(\{\w+\})/).map((part) => {
        const m = /^\{(\w+)\}$/.exec(part);
        if (m) { names.push(m[1]); return '([\\s\\S]*?)'; }
        return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }).join('');
      templates.push({ key, names, re: new RegExp('^' + src + '$'), weight: literal.length });
    }
    templates.sort((a, b) => b.weight - a.weight);
  }
  function tr(msg, depth = 0) {
    const s = String(msg == null ? '' : msg);
    if (lang !== 'en' || !s) return s;
    if (EN[s] !== undefined) return T(s);
    if (!templates) compileTemplates();
    for (const tpl of templates) {
      const m = tpl.re.exec(s);
      if (!m) continue;
      const params = {};
      tpl.names.forEach((name, i) => { params[name] = depth < 1 ? tr(m[i + 1], depth + 1) : m[i + 1]; });
      return T(tpl.key, params);
    }
    return s;
  }

  // ── DOM ─────────────────────────────────────────────────────────────────────
  const hasDom = typeof document !== 'undefined';
  const norm = (s) => String(s).replace(/\s+/g, ' ').trim();
  const records = new Set();   // L.text / L.textTr 记过键的元素

  function renderRecord(el) {
    const r = el.__i18n;
    if (!r) return;
    el.textContent = r.tr !== undefined ? tr(r.tr) : T(r.key, r.params);
  }
  function text(el, key, params) {
    if (!el) return;
    el.__i18nDyn = true;
    el.__i18n = { key, params };
    records.add(el);
    renderRecord(el);
  }
  function textTr(el, msg) {
    if (!el) return;
    el.__i18nDyn = true;
    el.__i18n = { tr: String(msg == null ? '' : msg) };
    records.add(el);
    renderRecord(el);
  }
  function textRaw(el, s) {
    if (!el) return;
    el.__i18nDyn = true;
    el.__i18n = null;
    records.delete(el);
    el.textContent = s;
  }

  function apply() {
    if (!hasDom) return;
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
    for (const el of document.querySelectorAll('[data-i18n]')) {
      if (el.__i18nZh === undefined) el.__i18nZh = el.innerHTML;
      if (el.__i18nDyn) continue;   // 已被脚本改写过（动态文案 / 主进程现成文案），交给下面的记录
      const v = lang === 'en' ? EN[norm(el.__i18nZh)] : undefined;
      const want = v !== undefined ? pick(v) : el.__i18nZh;
      if (el.innerHTML !== want) el.innerHTML = want;
    }
    for (const el of document.querySelectorAll('[data-i18n-attr]')) {
      if (!el.__i18nAttrZh) el.__i18nAttrZh = {};
      for (const name of el.getAttribute('data-i18n-attr').split(/[\s,]+/).filter(Boolean)) {
        if (!(name in el.__i18nAttrZh)) el.__i18nAttrZh[name] = el.getAttribute(name) || '';
        const zh = el.__i18nAttrZh[name];
        const v = lang === 'en' ? EN[zh] : undefined;
        const want = v !== undefined ? pick(v) : zh;
        if (el.getAttribute(name) !== want) el.setAttribute(name, want);
      }
    }
    for (const el of records) renderRecord(el);
    syncToggles();
  }

  // ── 切换与持久化 ────────────────────────────────────────────────────────────
  const listeners = new Set();
  function emit() {
    for (const fn of listeners) { try { fn({ lang }); } catch (e) { console.error(e); } }
  }
  function switchTo(next) {
    if (next === lang) return false;
    lang = next;
    apply();
    emit();
    return true;
  }
  /** 就地切换并持久化。壳里走 BridgeDesktop.setLang（写 client.json、托盘跟着变）；预览里改地址栏 ?lang=。 */
  function set(next) {
    if (next !== 'zh' && next !== 'en') return Promise.resolve({ ok: false, lang });
    switchTo(next);
    const bd = root.BridgeDesktop;
    if (bd && typeof bd.setLang === 'function') {
      return Promise.resolve(bd.setLang(next)).catch(() => ({ ok: false, lang }));
    }
    try {
      const u = new URL(root.location.href);
      u.searchParams.set('lang', next);
      root.history.replaceState(root.history.state, '', u.href);
    } catch { /* file:// 下可能不让改，只影响刷新后的语言 */ }
    return Promise.resolve({ ok: true, lang });
  }
  function onChange(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }
  try {
    const bd = root.BridgeDesktop;
    if (bd && bd.i18n && typeof bd.i18n.onChange === 'function') {
      bd.i18n.onChange((payload) => {
        const next = payload && payload.lang;
        if (next === 'zh' || next === 'en') switchTo(next);
      });
    }
  } catch { /* 老壳 */ }

  // ── 「简体中文 / English」分段按钮：墨与象牙的分段控件（与 ink.css 的 .seg 同一观感，令牌取 ink.css，没引就用回落值）──
  const toggles = new Set();
  const TOGGLE_CSS = `
.lang-seg { display: inline-flex; height: 28px; padding: 2px; border-radius: 9px; background: var(--ctl, rgba(29,27,24,.14)); }
.lang-seg button {
  display: inline-flex; align-items: center; padding: 0 10px; border: 0; margin: 0; border-radius: 7px;
  background: transparent; color: var(--ink-2, rgba(29,27,24,.6)); font: 500 12px/1 var(--font, system-ui, sans-serif);
  cursor: default; white-space: nowrap;
  transition: background-color .11s ease, color .11s ease, box-shadow .11s ease;
}
.lang-seg button:hover { color: var(--ink, #1d1b18); }
.lang-seg button[aria-pressed="true"] { background: var(--raised, #fff); color: var(--ink, #1d1b18); font-weight: 600; box-shadow: 0 1px 3px rgba(0,0,0,.18), 0 0 0 .5px var(--line, rgba(29,27,24,.085)); }
.lang-seg button:focus-visible { outline: none; box-shadow: var(--focus, 0 0 0 2px rgba(29,27,24,.35)); }
.lang-seg .ck { display: none; }
`;
  function syncToggles() {
    for (const seg of toggles) {
      seg.setAttribute('aria-label', T('语言'));
      for (const b of seg.querySelectorAll('button[data-lang]')) b.setAttribute('aria-pressed', String(b.dataset.lang === lang));
    }
  }
  function mountToggle(host) {
    if (!hasDom || !host) return null;
    if (!document.getElementById('lang-seg-css')) {
      const style = document.createElement('style');
      style.id = 'lang-seg-css';
      style.textContent = TOGGLE_CSS;
      document.head.appendChild(style);
    }
    const seg = document.createElement('div');
    seg.className = 'lang-seg';
    seg.setAttribute('role', 'group');
    // 语言名本身永远用各自的语言写（GLOSSARY §2）
    for (const [code, label, htmlLang] of [['zh', '简体中文', 'zh-CN'], ['en', 'English', 'en']]) {   // i18n-ignore
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.lang = code;
      b.lang = htmlLang;
      b.innerHTML = '<svg class="ck" viewBox="0 0 24 24" aria-hidden="true"><path d="M9.55 17.3 4.8 12.55l1.4-1.4 3.35 3.35 8.25-8.25 1.4 1.4z" fill="currentColor"/></svg>';
      b.appendChild(document.createTextNode(label));
      b.addEventListener('click', () => { if (code !== lang) set(code); });
      seg.appendChild(b);
    }
    host.appendChild(seg);
    toggles.add(seg);
    syncToggles();
    return seg;
  }

  // <html lang> 尽早就位（页面其余部分由页面脚本开头的 L.apply() 换）
  if (hasDom && lang === 'en') document.documentElement.lang = 'en';

  return Object.freeze({
    EN, T, tc, N, tr, text, textTr, textRaw, apply, set, onChange, mountToggle,
    lang: () => lang,
    isEn: () => lang === 'en',
  });
});
