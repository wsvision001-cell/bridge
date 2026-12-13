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
    '预热工作空间、连接 agent 与原生浏览器…': 'Preparing the workspace, connecting agents and the built-in browser…',
    '服务控制台': 'Admin console',
    '重新启动': 'Restart',
    '修改设置': 'Change settings',

    // —— server-setup.html（本机服务端设置向导 / 「访问信息」）——
    '设置本机服务端': 'Set up the local server',
    '本机服务端': 'Local server',
    '重新配置本机服务端': 'Reconfigure the local server',
    '本机服务端 · 访问信息': 'Local server · Access details',
    '{n} / 4': '{n} / 4',
    '用这台电脑当 bridge 服务器': 'Use this computer as your Bridge server',
    'Claude 在这台电脑上运行。手机、平板和别的电脑连过来，用的是这里的会话和文件。':
      'Claude runs on this computer. Phones, tablets and other computers connect to it and use the sessions and files here.',
    '这台电脑是服务器': 'This computer is the server',
    '关掉窗口服务也不停，它在托盘里继续运行；在托盘里点「退出」才会停。':
      'Closing the window doesn’t stop the server. It keeps running in the system tray until you choose Quit there.',
    '也是你的一台设备': 'It’s also one of your devices',
    '它会自动登记成你的设备。agent 默认只能看屏幕，要动手先问你；托盘里随时能改。':
      'It registers itself as your device. By default, agents can only see the screen and ask before doing anything. You can change this anytime in the system tray.',
    '只需要两样': 'You only need two things',
    '工作空间和 Claude 账号。扩展、公网访问、多用户之后都能在设置里改。':
      'A workspace and a Claude account. Extensions, public access and multiple users can all be set up later in Settings.',
    '开始设置': 'Get started',
    '改为连接已有服务器': 'Connect to an existing server instead',
    '基础设置': 'Basic settings',
    '工作空间是 agent 干活的根目录。这几项之后都能回来改。': 'The workspace is the root folder agents work in. You can come back and change these later.',
    '工作空间': 'Workspace',
    '工作空间目录': 'Workspace folder',
    '选择…': 'Choose…',
    '谁能连接': 'Who can connect',
    '同一网络的设备': 'Devices on the same network',
    '只有这台电脑': 'Only this computer',
    '端口': 'Port',
    '服务端口': 'Server port',
    '只有这台电脑能打开。要让手机连，回来改这里，或在下一步开公网访问。':
      'Only this computer can open it. To let your phone connect, change this later or turn on public access in the next step.',
    '同一网络里的手机打开 {url}（{nic}）': 'Phones on the same network open {url} ({nic})',
    '这台电脑现在没连上局域网；连上以后同一网络里的设备就能打开。':
      'This computer isn’t on a local network right now. Once it is, devices on the same network can connect.',
    '正在检查…': 'Checking…',
    '空闲，可以用': 'Available',
    '本机服务端正在用它': 'In use by this local server',
    '这台电脑上已有另一套 bridge 在用这个端口': 'Another Bridge server on this computer is using this port',
    '被别的程序占用了': 'In use by another app',
    '改用 {port}': 'Use {port}',
    '工作空间要填一个绝对路径（例如 D:\\bridge-vault）。': 'Enter an absolute workspace path (e.g. D:\\bridge-vault).',
    '别把整个磁盘当工作空间，选一个文件夹（例如 D:\\bridge-vault）。': 'Don’t use a whole drive as the workspace. Choose a folder (e.g. D:\\bridge-vault).',
    '端口要在 1024–65535 之间。': 'The port must be between 1024 and 65535.',
    '端口 {port} 已经被占用，换一个（比如 {suggest}）。': 'Port {port} is already in use. Choose another one (such as {suggest}).',
    '端口 {port} 已经被占用，换一个。': 'Port {port} is already in use. Choose another one.',
    '接入 Claude': 'Connect Claude',
    '二选一：Claude 订阅（Pro / Max）的令牌，或 Anthropic API Key（按用量计费）。现在没有可以先跳过。':
      'Use either a Claude subscription (Pro or Max) token or an Anthropic API key (billed by usage). If you don’t have one yet, you can skip this step.',
    '订阅令牌': 'Subscription token',
    'API Key': 'API key',
    'Claude 订阅令牌': 'Claude subscription token',
    'Anthropic API Key': 'Anthropic API key',
    '在任何登录过 Claude 的电脑上运行 <code>claude setup-token</code>，把生成的长令牌整段粘进来。这台电脑不用装 Claude。':
      'On any computer that’s signed in to Claude, run <code>claude setup-token</code> and paste the whole long token it generates. Claude doesn’t need to be installed on this computer.',
    '复制命令': 'Copy command',
    '在 Anthropic 控制台创建。用了 API Key，订阅号池里的令牌就不再生效。':
      'Create one in the Anthropic Console. While an API key is set, tokens in the Subscription Pool aren’t used.',
    '打开 Anthropic 控制台': 'Open the Anthropic Console',
    '跳过也没关系：之后进 bridge，在「设置 › Claude › 订阅号池」里添加。':
      'It’s fine to skip. You can add one later in The Bridge under Settings › Claude › Subscription Pool.',
    '现在用的是 Anthropic API Key（尾号 {tail}）。留空就保持不变。': 'Currently using an Anthropic API key (ending in {tail}). Leave this blank to keep it.',
    '号池里已有 {n} 个订阅令牌，当前用「{label}」。留空就保持不变。': {
      one: 'The Subscription Pool has {n} token, and “{label}” is in use. Leave this blank to keep it.',
      other: 'The Subscription Pool has {n} tokens, and “{label}” is in use. Leave this blank to keep it.',
    },
    '这台电脑登录过 Claude Code，不填也能用（用的就是那个账号）。':
      'Claude Code is signed in on this computer, so it works without a token (using that account).',
    '这是 API Key，不是订阅令牌：切到「API Key」再填。': 'That’s an API key, not a subscription token. Switch to API key and paste it there.',
    '这不像订阅令牌：应该以 sk-ant-oat01- 开头（claude setup-token 生成的那一长串）。':
      'That doesn’t look like a subscription token. It should start with sk-ant-oat01- (the long string from claude setup-token).',
    '这是订阅令牌，不是 API Key：切到「订阅令牌」再填。': 'That’s a subscription token, not an API key. Switch to Subscription token and paste it there.',
    '这不像 Anthropic API Key：应该以 sk-ant-api 开头。': 'That doesn’t look like an Anthropic API key. It should start with sk-ant-api.',
    '先跳过': 'Skip for now',
    '保存并启动': 'Save and start',
    '保存并重启服务': 'Save and restart the server',
    '正在验证…': 'Verifying…',
    'Anthropic 不认这个凭据': 'Anthropic didn’t accept this credential',
    'Anthropic 不认这个令牌（HTTP {status}）': 'Anthropic didn’t accept this token (HTTP {status})',
    '没能联网验证 Claude 凭据（{reason}），已先保存。进 bridge 后发一条消息试试，不行就到「设置 › Claude」里改。':
      'Couldn’t verify the Claude credential online ({reason}), so it was saved anyway. Send a message in The Bridge to test it, and change it under Settings › Claude if it doesn’t work.',
    '出门在外也能用': 'Use it when you’re away',
    '开了公网访问，手机不在家也能连上这台电脑；不开就只能在同一网络里用。':
      'With public access on, your phone can reach this computer from anywhere. Without it, it only works on the same network.',
    '写入配置': 'Save settings',
    '启动本机服务端': 'Start the local server',
    '正在启动本机服务端…': 'Starting the local server…',
    '本机服务端已启动': 'Local server started',
    '本机服务端没有起来': 'The local server didn’t start',
    '就绪': 'Ready',
    '返回修改': 'Go back and edit',
    '正在重新启动…': 'Restarting…',
    '公网访问': 'Public access',
    '临时地址': 'Temporary URL',
    '临时地址（试用，重启会换）': 'Temporary URL (for trying it out; changes on restart)',
    '不用注册，马上得到一个 https://….trycloudflare.com 地址。服务端每次重启都会换地址。':
      'Get an https://….trycloudflare.com URL right away, no sign-up needed. The URL changes every time the server restarts.',
    '自己的域名（Cloudflare 隧道）': 'Your own domain (Cloudflare Tunnel)',
    '地址固定。需要一个托管在 Cloudflare 的域名。': 'A fixed URL. Needs a domain hosted on Cloudflare.',
    '在 Cloudflare 控制台 Zero Trust → Networks → Tunnels 新建隧道，把令牌粘到上面；再给它加一个 Public Hostname，服务填 http://localhost:{port}。对外地址可不填。':
      'In the Cloudflare dashboard, create a tunnel under Zero Trust → Networks → Tunnels and paste its token above. Then add a Public Hostname with the service set to http://localhost:{port}. The public URL is optional.',
    '隧道令牌': 'Tunnel token',
    '对外地址': 'Public URL',
    '已有反向代理': 'Existing reverse proxy',
    'Nginx、Caddy 之类已经把你的域名转到这台电脑的 {port} 端口。': 'Nginx, Caddy or a similar proxy already forwards your domain to port {port} on this computer.',
    '暂不开启': 'Not now',
    '只在这台电脑和同一网络里用。之后在服务端控制台的「公网访问」里随时打开。':
      'Use it only on this computer and the same network. You can turn it on anytime under Public access in the admin console.',
    '跳过': 'Skip',
    '正在启动…': 'Starting…',
    '正在处理…': 'Working…',
    '完成': 'Done',
    '保存': 'Save',
    '开启临时地址': 'Get a temporary URL',
    '关闭公网访问': 'Turn off public access',
    '先粘贴隧道令牌': 'Paste the tunnel token first',
    '先填对外地址': 'Enter the public URL first',
    '临时地址已开启': 'Temporary URL is on',
    '对外地址能打开': 'Public URL is reachable',
    '已连上 Cloudflare': 'Connected to Cloudflare',
    '还没连上': 'Not connected yet',
    '没有开启': 'Off',
    '这个版本的客户端还不支持在这里设置公网访问': 'This version of the app can’t set up public access here',
    '本机服务端已就绪': 'Your local server is ready',
    '这台电脑现在是你的 bridge 服务器，也登记成了你的一台设备。': 'This computer is now your Bridge server, and it’s registered as one of your devices.',
    '访问信息': 'Access details',
    '把这些告诉要连过来的手机和电脑。': 'Share these with the phones and computers that will connect.',
    // 「手机扫码连接」（S1-2，与网页字典 web/src/i18n/en/pairing.js 同一个中文键时英文一致）
    '手机扫码连接': 'Connect a phone',
    '配对码': 'Pairing code',
    '换一个': 'New code',
    '再连一台': 'Connect another',
    '不是你？撤销': 'Not you? Revoke',
    '手机 App 首屏点「扫码连接」扫一下就连上，以管理员身份登录；没装 App 用相机扫也能打开网页版。码 3 分钟内有效、只能用一次，只给你自己的手机扫。':
      'Tap Scan to connect on the phone app’s first screen and scan to connect and sign in as admin. Without the app, scanning with the camera opens the web version. The code is valid for 3 minutes, works once, and should only be scanned by your own phone.',
    '正在出码…': 'Creating a code…',
    '{t} 后换新码': 'New code in {t}',
    '已连接：{device}': 'Connected: {device}',
    '未知设备': 'Unknown device',
    '已撤销这次连接': 'This connection was revoked',
    '二维码已过期，点「换一个」': 'The QR code expired. Click New code.',
    '没出成二维码': 'Couldn’t create a QR code',
    '这台服务器只允许本机访问，手机连不上：先打开公网访问，或允许局域网连接，再出码。':
      'This server only accepts connections from this computer, so phones can’t reach it. Turn on public access or allow LAN connections, then show the code again.',
    '手机会连到 {host}': 'The phone will connect to {host}',
    '配对码领得太频繁，请稍后再试': 'Pairing codes are being created too often. Try again later.',
    '配对请求过多，请稍后再试': 'Too many pairing requests. Try again later.',
    '要收回那台设备的登录：去控制台「管理员登录」或「设备」里单独吊销。':
      'To take back that device’s sign-in, revoke it in the admin console under Admin sign-in or Devices.',
    '这次配对已经撤销不了了：去「管理员登录」或「设备」里单独吊销那台设备': 'This pairing can no longer be revoked here. Revoke that device under Admin sign-in or Devices.',
    '访问令牌': 'Access token',
    '显示': 'Show',
    '隐藏': 'Hide',
    '手机和别的电脑第一次登录时用它（登录框里选「用访问令牌登录」）。之后在托盘「本机服务端 › 访问信息」里随时能再看。':
      'Phones and other computers use it the first time they sign in (choose “Sign in with access token”). You can see it again anytime in the system tray under Local server › Access details.',
    '地址': 'Addresses',
    '这台电脑': 'This computer',
    '局域网 · {nic}': 'Local network · {nic}',
    '公网': 'Internet',
    '公网 · 临时地址': 'Internet · Temporary URL',
    '还有 {n} 个地址': { one: '{n} more address', other: '{n} more addresses' },
    '开启公网访问': 'Turn on public access',
    '更改公网访问': 'Change public access',
    '手机不在家也能连上这台电脑': 'Reach this computer from your phone when you’re away',
    '换成自己的域名，或关掉': 'Switch to your own domain, or turn it off',
    '只允许这台电脑连接：手机在同一网络里也打不开。要改，托盘「本机服务端 › 重新配置…」。':
      'Only this computer can connect, so phones can’t open it even on the same network. To change this, use Local server › Reconfigure… in the system tray.',
    '这台电脑现在没连上局域网，只有本机地址能用。': 'This computer isn’t on a local network right now, so only the address on this computer works.',
    '接下来': 'Next steps',
    '手机': 'Phone',
    '浏览器打开上面的地址，用访问令牌登录；也可以装 Android App。': 'Open an address above in the browser and sign in with the access token, or install the Android app.',
    '浏览器打开上面的地址，用访问令牌登录；装 Android App 就在手机浏览器里打开 {url}。': 'Open an address above in the browser and sign in with the access token. To install the Android app, open {url} in your phone’s browser.',
    '复制下载地址': 'Copy download link',
    '别的电脑': 'Other computers',
    '装桌面客户端，第一次打开时选「连接我的服务器」。': 'Install the desktop app and choose “Connect to my server” the first time you open it.',
    '下载客户端': 'Get the desktop app',
    '开机自动启动': 'Start at sign-in',
    '登录 Windows 后在托盘里启动，服务跟着起来。电脑没登录时服务不运行。已默认打开，可在这里关；关掉后升级也不会自动打开。':
      'Starts in the system tray when you sign in to Windows, and the server starts with it. The server doesn’t run while no one is signed in. On by default; turn it off here and updates won’t turn it back on.',
    '插电时保持在线': 'Stay online when plugged in',
    '插着电不会闲置睡眠，屏幕照常关': 'Won’t sleep when idle while plugged in; the screen still turns off',
    '在用电池：照常睡眠，插上电再接着保持': 'On battery: sleeps as usual; stays online again once plugged in',
    '关着：插电闲置 {n} 分钟后电脑会睡眠': { one: 'Off: plugged in, this computer sleeps after {n} minute idle', other: 'Off: plugged in, this computer sleeps after {n} minutes idle' },
    '关着：电源计划本来就不让电脑自动睡眠': 'Off: your power plan already keeps this computer from sleeping',
    '关着：电脑按电源计划睡眠': 'Off: this computer sleeps according to its power plan',
    '这台电脑的 agent 权限': 'Agent access to this computer',
    '默认「观察」：能看屏幕，要动手先弹窗问你。在托盘里随时能改。':
      'Defaults to Observe: agents can see the screen and ask before doing anything. You can change this anytime in the system tray.',
    '扩展': 'Extensions',
    'Codex、Gemini、dimensio 在「扩展中心 › 功能扩展」里装；dimensio 的 key 在它自己的设置里填。':
      'Install Codex, Gemini and dimensio under Extensions › Modules. dimensio’s keys go in its own settings.',
    'Claude 还没配置认证': 'Claude isn’t set up yet',
    '进 bridge 后在「设置 › Claude › 订阅号池」里添加令牌；没配之前 Claude 发不出消息。':
      'In The Bridge, add a token under Settings › Claude › Subscription Pool. Until then, Claude can’t send messages.',
    '手机连不上局域网地址时，看看 Windows 防火墙有没有放行 node.exe（专用网络）。':
      'If your phone can’t open the local network address, check that Windows Firewall allows node.exe on private networks.',
    '进入 bridge': 'Open The Bridge',
    '重新配置…': 'Reconfigure…',
    // client/agent/server-setup.mjs 写配置前校验抛的中文（经 IPC 原样到页面，tr() 按模板翻）
    '工作空间不能放在系统目录里：{path}': 'The workspace can’t be in a system folder: {path}',
    '工作空间建不出来或写不进去：{path}（{error}）': 'Couldn’t create or write to the workspace: {path} ({error})',
    // 服务端 runtime/public-access.mjs 原样返回的提示 / 报错（英文与网页 web/src/i18n/en/admin-console.js 一致）
    '没有开公网访问：只能在这台机器上或同一局域网里打开。要在外面用手机访问，选一种方式打开。': 'Public access is off, so the server only opens on this machine or the same local network. To use it from your phone outside, pick a method below.',
    '正在下载 cloudflared {version}（{pct}%）…': 'Downloading cloudflared {version} ({pct}%)…',
    '这台机器的隧道由{label}托管，这里不再另起隧道。': 'This machine’s tunnel is managed by {label}, so no extra tunnel is started here.',
    '没有在这里开公网访问。这台机器另有{label}在托管隧道。': 'Public access isn’t turned on here. A tunnel on this machine is already managed by {label}.',
    '本机脚本（admin.ps1 / task-tunnel.vbs）': 'local scripts (admin.ps1 / task-tunnel.vbs)',
    '系统服务 {name}': 'the {name} system service',
    'cloudflared 的 Windows 服务': 'the cloudflared Windows service',
    '缺少 cloudflared。': 'cloudflared is missing.',
    '填上你的对外地址（反向代理或域名指向本机 {port} 端口）。': 'Enter your public URL (a reverse proxy or domain pointing to port {port} on this machine).',
    '隧道令牌无效：到 Cloudflare 控制台重新复制这条隧道的令牌，粘贴后保存。': 'The tunnel token isn’t valid. Copy the tunnel’s token again from the Cloudflare dashboard, paste it, and save.',
    '向 Cloudflare 申请临时地址失败（限流或连不上 Cloudflare），会自动重试；一直不行就换成自己的域名（命名隧道）。': 'Couldn’t get a temporary URL from Cloudflare (rate-limited or Cloudflare unreachable). It retries automatically. If it keeps failing, switch to your own domain (named tunnel).',
    '连不上 Cloudflare 的边缘节点：防火墙挡了出站 7844 端口，或代理软件的 fake-ip 劫持了 DNS（把 cloudflared 设成直连）。': 'Can’t reach Cloudflare’s edge. A firewall may block outbound port 7844, or a proxy app’s fake-ip mode may be hijacking DNS (set cloudflared to connect directly).',
    '正在向 Cloudflare 申请临时地址（通常 10–30 秒）…': 'Requesting a temporary URL from Cloudflare (usually 10–30 seconds)…',
    '正在连接 Cloudflare 命名隧道…': 'Connecting the Cloudflare named tunnel…',
    '快速隧道没有连上，正在自动重试。': 'The quick tunnel didn’t connect. Retrying automatically.',
    '临时地址免注册即可用，但服务端或隧道每次重启都会换一个新地址（手机 App 里要跟着改）。长期使用建议绑定自己的域名（命名隧道）。': 'The temporary URL works without signing up, but it changes every time the server or tunnel restarts (update it in the phone app too). For long-term use, connect your own domain (named tunnel).',
    '从这台机器经公网打不开 {url}（{error}）。本机开着代理软件（fake-ip / TUN）或 DNS 还没更新时常见这种情况，外面的设备一般照样能打开，可以用手机流量试一下。地址只在 Cloudflare 明确说找不到这条隧道时才会自动更换。': 'This machine can’t open {url} through the internet ({error}). This often happens when a proxy app (fake-ip / TUN) is running here or DNS hasn’t updated yet, and other devices can usually still open it. Try it on your phone’s mobile data. The URL only changes automatically when Cloudflare reports that it can’t find this tunnel.',
    '已连上 Cloudflare，但还不知道对外地址：在 Cloudflare 控制台给这条隧道加一个 Public Hostname（服务填 http://localhost:{port}），或在这里填上对外地址。': 'Connected to Cloudflare, but the public URL isn’t known yet. Add a Public Hostname to this tunnel in the Cloudflare dashboard (service: http://localhost:{port}), or enter the public URL here.',
    '隧道已连上 Cloudflare，但经公网打不开 {url}：检查 Cloudflare 控制台里这条隧道的 Public Hostname 是否指向 http://localhost:{port}。': 'The tunnel is connected to Cloudflare, but {url} doesn’t open from the internet. Check that the tunnel’s Public Hostname in the Cloudflare dashboard points to http://localhost:{port}.',
    '已连上 Cloudflare。对外地址在 Cloudflare 控制台这条隧道的 Public Hostname 里配置，服务地址填 http://localhost:{port}。': 'Connected to Cloudflare. Set the public URL as a Public Hostname on this tunnel in the Cloudflare dashboard, with the service set to http://localhost:{port}.',
    '这个系统（{platform}/{arch}）没有可自动下载的 cloudflared，请自己安装 cloudflared（放进 PATH）后点「重新启动」': 'There’s no cloudflared download for this system ({platform}/{arch}). Install cloudflared yourself (on the PATH), then select Restart',
    '下载 cloudflared 失败：{error}。可以自己安装 cloudflared（放进 PATH，或放到 {dir}）后点「重新启动」': 'Couldn’t download cloudflared: {error}. You can install cloudflared yourself (on the PATH, or at {dir}), then select Restart',
    '这是不带访问令牌的本机调试实例，不能开公网访问。': 'This is a local debug instance without an access token, so it can’t be made public.',
    '这是不带访问令牌的本机调试实例，不能开公网访问': 'This is a local debug instance without an access token, so it can’t be made public',
    '服务端还没准备好，稍后再试。': 'The server isn’t ready yet. Try again in a moment.',
    '服务端还没准备好，稍后再试': 'The server isn’t ready yet. Try again in a moment',
    '这台机器的隧道由{label}托管，不能再在这里开隧道': 'This machine’s tunnel is managed by {label}, so a tunnel can’t be started here',
    '没认出隧道令牌：在 Cloudflare 控制台 Zero Trust → Networks → Tunnels 里复制这条隧道的令牌（eyJ 开头的一长串，整条安装命令粘进来也行）': 'That doesn’t look like a tunnel token. Copy the token from Zero Trust → Networks → Tunnels in the Cloudflare dashboard (a long string starting with eyJ; pasting the whole install command also works)',
    '对外地址不对：要像 https://bridge.example.com 这样': 'That public URL isn’t valid. Use something like https://bridge.example.com',
    '命名隧道要先粘贴隧道令牌': 'Paste the tunnel token first for a named tunnel',
    '填上对外地址，例如 https://bridge.example.com': 'Enter the public URL, such as https://bridge.example.com',
    '公网访问没开': 'Public access is off',
    '起不来新的隧道，原来的隧道照常在跑': 'Couldn’t start the new tunnel. The previous tunnel is still running',
    '隧道令牌无效，原来的隧道照常在跑': 'The tunnel token isn’t valid. The previous tunnel is still running',
    '新隧道在限定时间内没连上 Cloudflare，原来的隧道照常在跑（看下面的日志）': 'The new tunnel didn’t connect to Cloudflare in time. The previous tunnel is still running (see the log below)',
    '起不来新的隧道，原来的隧道也意外退出了，正在按原来的设置重新拉起': 'Couldn’t start the new tunnel, and the previous tunnel also exited unexpectedly. Restarting it with the previous settings',
    '新隧道在限定时间内没连上 Cloudflare，原来的隧道也意外退出了，正在按原来的设置重新拉起（看下面的日志）': 'The new tunnel didn’t connect to Cloudflare in time, and the previous tunnel also exited unexpectedly. Restarting it with the previous settings (see the log below)',

    // —— console.html（壳原生服务控制台；与网页 SaControl 同概念处英文一致）——
    'bridge 服务控制台': 'Bridge admin console',
    '正在查看服务状态…': 'Checking service status…',
    '进程': 'Processes',
    '重启服务只换 node 进程、不动隧道（外网地址不变）。':
      'Restarting the service only replaces the node process and leaves the tunnel alone (the public URL stays the same).',
    '开机自启': 'Run on startup',
    '日志': 'Logs',
    '读取中…': 'Loading…',
    '位置': 'Locations',
    '服务掉线时自动打开本窗口': 'Open this window when the service goes down',
    '回到 app': 'Back to app',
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
    'bridge 服务': 'Bridge service',
    'Cloudflare 隧道': 'Cloudflare Tunnel',
    '看门狗': 'Watchdog',
    '服务与隧道': 'Service and tunnel',
    '端口被 {name}（PID {pid}）占着': 'Port in use by {name} (PID {pid})',
    '别的程序': 'another app',
    '已跑 {t}': 'Up {t}',
    '无响应': 'Not responding',
    '端口被占': 'Port in use',
    '运行中': 'Running',
    '已停止': 'Stopped',
    '全部重启': 'Restart both',
    '两个一起换，先服务后隧道': 'Restarts both: the service first, then the tunnel',
    'bridge 服务运行中': 'The Bridge service is running',
    'bridge 进程在，但没有应答': 'The Bridge process is up but not responding',
    'bridge 服务已停止': 'The Bridge service is stopped',
    '本机运行时': 'Local runtime',
    '{url}　·　{where}': '{url} · {where}',
    '{url}　·　{where}　·　admin.ps1：{error}': '{url} · {where} · admin.ps1: {error}',
    '这台机器上没有 admin.ps1，只能代为拉起服务；停止/重启请在 bridge 工程侧维护。':
      'admin.ps1 isn’t on this computer, so this app can only start the service. Stop or restart it from the Bridge project.',
    '重启服务只换 node 进程、不动隧道（外网地址不变）；重启隧道会换 trycloudflare 地址（固定域名不受影响）。':
      'Restarting the service only replaces the node process and leaves the tunnel alone (the public URL stays the same). Restarting the tunnel gets a new trycloudflare URL (fixed domains aren’t affected).',
    '本地运行时由这个 app 亲自托管：关掉 app 服务也会停。': 'This app runs the local runtime itself. Quitting the app stops the service too.',
    '登录时自动拉起': 'Start at sign-in',
    '已装': 'Installed',
    '未装': 'Not installed',
    '服务 {server}　隧道 {tunnel}　看门狗 {watchdog}': 'Service {server} · Tunnel {tunnel} · Watchdog {watchdog}',
    'bridge 工程': 'Bridge project',
    '桌面壳日志': 'Desktop app log',
    '服务输出日志': 'Service output log',
    '维护脚本': 'Maintenance script',
    '打开位置': 'Show in Explorer',
    '没有日志': 'No logs',
    '读不到：{error}': 'Couldn’t read the log: {error}',
    '（空）': '(Empty)',
    '读状态失败：{error}': 'Couldn’t read the status: {error}',
    '失败：{error}': 'Failed: {error}',
    '未知错误': 'Unknown error',
    '服务还没起来，app 会停在离线缓存上': 'The service isn’t up yet. The app will stay on its offline copy.',
    '这个页面要在 bridge 桌面 app 里打开': 'Open this page in The Bridge desktop app',
    '它依赖桌面壳的原生能力桥（BridgeDesktop）。': 'It needs the desktop app’s native bridge (BridgeDesktop).',
    // 动作进行中 / 完成的 toast：沿用原先「正在」+ 动作 + 对象 的拼法当键（中文逐字不变），英文逐句写
    '正在启动bridge 服务…': 'Starting the Bridge service…',
    '正在停止bridge 服务…': 'Stopping the Bridge service…',
    '正在重启bridge 服务…': 'Restarting the Bridge service…',
    '正在启动Cloudflare 隧道…': 'Starting Cloudflare Tunnel…',
    '正在停止Cloudflare 隧道…': 'Stopping Cloudflare Tunnel…',
    '正在重启Cloudflare 隧道…': 'Restarting Cloudflare Tunnel…',
    '正在启动看门狗…': 'Starting the watchdog…',
    '正在停止看门狗…': 'Stopping the watchdog…',
    '正在重启看门狗…': 'Restarting the watchdog…',
    '正在重启服务与隧道…': 'Restarting the service and tunnel…',
    '正在安装自启…': 'Adding to startup…',
    '正在移除自启…': 'Removing from startup…',
    '完成：启动bridge 服务': 'Bridge service started',
    '完成：停止bridge 服务': 'Bridge service stopped',
    '完成：重启bridge 服务': 'Bridge service restarted',
    '完成：启动Cloudflare 隧道': 'Cloudflare Tunnel started',
    '完成：停止Cloudflare 隧道': 'Cloudflare Tunnel stopped',
    '完成：重启Cloudflare 隧道': 'Cloudflare Tunnel restarted',
    '完成：启动看门狗': 'Watchdog started',
    '完成：停止看门狗': 'Watchdog stopped',
    '完成：重启看门狗': 'Watchdog restarted',
    '完成：重启服务与隧道': 'Service and tunnel restarted',
    '完成：安装自启': 'Added to startup',
    '完成：移除自启': 'Removed from startup',
    // 浏览器 mock（console.html?mock=…，只在 http 预览里出现）
    '桌面壳': 'Desktop app',
    'bridge 输出': 'Bridge output',
    '停止 bridge 服务？': 'Stop the Bridge service?',
    '手机、网页会立刻断连。': 'Phones and web clients will disconnect immediately.',

    // —— connect.html（连接服务器）/ 启动页新文案 ——
    '正在连接服务端': 'Connecting to the server…',
    '正在准备…': 'Getting ready…',
    '换服务器': 'Change server',
    '重试': 'Try again',
    '正在重新连接…': 'Reconnecting…',
    '连接 bridge 服务器': 'Connect to a Bridge server',
    '连接 bridge': 'Connect to The Bridge',
    'Claude 跑在服务器上；这台电脑登录后会登记成你的一台设备，你允许时服务器上的 Claude 能看屏幕、操作它。':
      'Claude runs on a server. After you sign in, this computer registers as one of your devices, so Claude on the server can see the screen and use it when you allow it.',
    '连接我的服务器': 'Connect to my server',
    '服务器在 VPS 或别的电脑上。': 'Your server is on a VPS or another computer.',
    'Claude 跑在服务器上；这台 Mac 只负责连上去用，登录后会登记成你的一台设备。':
      'Claude runs on a server. This Mac just connects to it, and registers as one of your devices after you sign in.',
    '服务器在局域网里的另一台电脑或 VPS 上。': 'Your server is on another computer on your network, or on a VPS.',
    '服务器地址': 'Server address',
    '连接': 'Connect',
    '公网地址用 https；局域网 IP、localhost 用 http——不写会自动补上。':
      'Public addresses use https, and local network IPs and localhost use http. It’s added for you if you leave it out.',
    '用这台电脑当服务器': 'Use this computer as the server',
    'Claude 在这台电脑上运行，手机和别的电脑连过来。设好工作空间和 Claude 账号就能用。':
      'Claude runs on this computer, and your phone and other computers connect to it. Just set up a workspace and a Claude account.',
    '继续用这台电脑': 'Keep using this computer',
    '继续设置': 'Continue setup',
    '还没有服务器？': 'Don’t have a server yet?',
    '这台电脑也能自己当服务器：重新运行安装包，安装类型选<b>「桌面客户端 + 本机服务端」</b>，已有的设置都会保留。装好后这里会多出「用这台电脑当服务器」。':
      'This computer can be the server too. Run the installer again and choose <b>Desktop app + local server</b>. Your settings are kept. After that, “Use this computer as the server” appears here.',
    '下载安装包': 'Download the installer',
    '正在连接…': 'Connecting…',
    '连接失败': 'Couldn’t connect',
    '先填服务器地址': 'Enter the server address first',

    // —— server-setup.html 引导重做（11-27）：你好 → 分页 → 出门在外 → 手机；重新配置；访问信息 ——
    '设置 bridge': 'Set up The Bridge',
    '你好': 'Hello',
    '分页': 'Pages',
    '出门在外': 'On the go',
    '电脑上的 agent，随身带着': 'Your computer’s agents, wherever you go',
    'Claude Code、Codex、Antigravity 跑在你自己的电脑上；<br>手机、平板和别的电脑连过来，看着它们干活，接着往下说。':
      'Claude Code, Codex and Antigravity run on your own computer.<br>Connect from your phone, tablet or another computer to watch them work and keep the conversation going.',
    'agent 跑在这台电脑上。第一次用 bridge，选这个。': 'Agents run on this computer. Choose this if you’re new to The Bridge.',
    '本机服务端已经设置好了，回到 bridge。': 'The local server is already set up. Go back to The Bridge.',
    '这台电脑没装服务端组件。重新运行安装包，安装类型选「桌面客户端 + 本机服务端」，已有的设置都会保留。':
      'The server component isn’t installed on this computer. Run the installer again and choose Desktop app + local server. Your settings are kept.',
    '连接已有的服务器': 'Connect to an existing server',
    '服务器在 VPS 或另一台电脑上，有地址就行。': 'The server is on a VPS or another computer. All you need is its address.',
    '高级': 'Advanced',
    '不换了，返回': 'Keep the current server',
    '填服务器地址。公网地址用 https，局域网 IP 用 http；不写会自动补上。':
      'Enter the server address. Public addresses use https and local network IPs use http. It’s added for you if you leave it out.',
    '这台电脑当服务器时': 'When this computer is the server',
    '这台电脑当服务器': 'This computer as the server',
    '端口 {port}': 'Port {port}',
    '同一网络': 'Same network',
    '只有这台': 'This computer only',
    '开机启动': 'Starts at sign-in',
    '不自启': 'Doesn’t start at sign-in',
    '只有这台电脑自己能打开': 'Only this computer can open it',
    '同一网络的手机打开 {url}': 'Phones on the same network open {url}',
    '这台电脑现在没连上局域网': 'This computer isn’t on a local network right now',
    '登录 Windows 后在托盘里启动': 'Starts in the system tray when you sign in to Windows',
    '不让电脑睡着，手机随时连得上': 'Keeps this computer awake so your phone can always connect',
    '{port} 被另一套 bridge 占着，已经自动换成 {next}': '{port} is used by another Bridge server, so {next} is used instead',
    '{port} 被别的程序占着，已经自动换成 {next}': '{port} is used by another app, so {next} is used instead',
    '正在重启本机服务端…': 'Restarting the local server…',
    '本机服务端 · {port}': 'Local server · {port}',
    '回到上一步改端口': 'Go back and change the port',
    '要用哪几个': 'Which ones do you want to use?',
    '点要用的那几个，每个都在这里单独登录；没准备好的先「稍后」，之后在设置里接着配。':
      'Pick the ones you want and sign in to each right here. If one isn’t ready yet, choose Later and finish it in Settings.',
    '下一步': 'Next',
    '还没选': 'Nothing picked yet',
    '已就绪 {r} 个 · 还没好 {l} 个': '{r} ready · {l} not ready yet',
    '已就绪 {r} 个': '{r} ready',
    'Anthropic 的编程 agent': 'Anthropic’s coding agent',
    'OpenAI 的编程 agent': 'OpenAI’s coding agent',
    'Google 的 agent 平台': 'Google’s agent platform',
    '接各家模型的 agent': 'An agent for any model provider',
    '生图、视频、配音、音乐': 'Images, video, voice and music',
    '要用 {name}': 'Use {name}',
    '这里装不了': 'Can’t install here',
    '未安装 · {size}': 'Not installed · {size}',
    '未安装': 'Not installed',
    '安装中…': 'Installing…',
    '装好了，正在重启…': 'Installed, restarting…',
    '装好了，重启后能用': 'Installed, ready after a restart',
    '待登录': 'Needs sign-in',
    '已装好': 'Installed',
    '登录中…': 'Signing in…',
    '可用 · {who}': 'Ready · {who}',
    '可用': 'Ready',
    '稍后再配': 'Later',
    '稍后': 'Later',
    '正在读它现在的状态…': 'Checking its current status…',
    '本机服务端起来以后，就在这里接着装和登录。': 'Once the local server is up, you can install and sign in right here.',
    '已接好': 'Connected',
    '这一版的 bridge 不带它': 'This version of The Bridge doesn’t include it',
    '这台服务端不能在这里装它：{why}。之后在「设置 › 扩展」里看看。': 'This server can’t install it here: {why}. Check Settings › Extensions later.',
    '先装 Codex 扩展，再用 ChatGPT 账号登录。': 'Install the Codex extension, then sign in with your ChatGPT account.',
    '先装 Antigravity 扩展（不含 agy 程序本身），再用 Google 账号登录。': 'Install the Antigravity extension (the agy app itself isn’t included), then sign in with your Google account.',
    '先装 dimensio 扩展，再给它一个模型服务的 Key。': 'Install the dimensio extension, then give it a key for a model provider.',
    '先装 Media Studio 扩展，再接一个 Gemini API Key 或 Google 云。': 'Install the Media Studio extension, then connect a Gemini API key or Google Cloud.',
    '正在安装…': 'Installing…',
    '安装扩展 · {size}': 'Install extension · {size}',
    '安装扩展': 'Install extension',
    '扩展装好了，本机服务端重启一次就能用（十几秒）。': 'The extension is installed. The local server needs one restart (about 15 seconds) before you can use it.',
    '重启本机服务端': 'Restart the local server',
    '没装上': 'Couldn’t install',
    '二选一：Claude 订阅（Pro / Max）的令牌，或 Anthropic API Key（按用量计费）。': 'Use either a Claude subscription (Pro or Max) token or an Anthropic API key (billed by usage).',
    '换成 API Key 时本机服务端会重启一次。': 'Switching to an API key restarts the local server once.',
    '就用它': 'Use that',
    '验证': 'Verify',
    '先填上订阅令牌或 API Key': 'Enter a subscription token or API key first',
    '没能联网验证（{reason}），已先保存。进 bridge 后发一条消息试试。': 'Couldn’t verify it online ({reason}), so it was saved anyway. Send a message in The Bridge to test it.',
    '订阅': 'Subscription',
    '号池里有订阅令牌（尾号 {tail}）': 'The Subscription Pool has a token (ending in {tail})',
    '用的是 Anthropic API Key': 'Using an Anthropic API key',
    '订阅令牌已加进号池（尾号 {tail}）': 'Token added to the Subscription Pool (ending in {tail})',
    '已接上 Anthropic API Key（尾号 {tail}）': 'Anthropic API key connected (ending in {tail})',
    '本机账号': 'This computer',
    '用这台电脑登录的 Claude Code 账号': 'Using the Claude Code account signed in on this computer',
    '在浏览器里登一下 ChatGPT 账号，回来就能用。之后在设置里能再加几个号轮换。': 'Sign in to ChatGPT in your browser and come back. You can add more accounts to rotate in Settings later.',
    '用 ChatGPT 登录': 'Sign in with ChatGPT',
    '在打开的网页里登 ChatGPT，再输入下面这串码。打不开时先在 ChatGPT「设置 › 安全」里打开「设备码登录」。':
      'Sign in to ChatGPT on the page that opened, then enter the code below. If it doesn’t work, turn on device code sign-in under Settings › Security in ChatGPT first.',
    '等你在浏览器里登录完…': 'Waiting for you to finish signing in…',
    '打开登录页': 'Open sign-in page',
    '没拿到登录码': 'Couldn’t get a sign-in code',
    '登录码过期了，再点一次': 'The code expired. Try again.',
    '没登上': 'Couldn’t sign in',
    '已登录 ChatGPT': 'Signed in to ChatGPT',
    '已登录 ChatGPT（{who}）': 'Signed in to ChatGPT ({who})',
    '在浏览器里登一下 Google 账号，回来就能用。之后在设置里能再加几个号轮换。': 'Sign in to Google in your browser and come back. You can add more accounts to rotate in Settings later.',
    '用 Google 登录': 'Sign in with Google',
    '在打开的网页里登 Google 账号，授权完把浏览器最后跳到的地址（或页面上的授权码）粘到下面。':
      'Sign in to Google on the page that opened. After you allow access, paste the address the browser ends up on (or the code on the page) below.',
    '在打开的网页里登 Google 账号，授权完这里会自己接上。': 'Sign in to Google on the page that opened. This will continue on its own once you allow access.',
    '回调地址或授权码': 'Callback address or code',
    '再打开一次': 'Open again',
    '没拿到登录地址': 'Couldn’t get a sign-in link',
    '授权过期了，再点一次': 'Authorization expired. Try again.',
    '先把地址或授权码粘进来': 'Paste the address or code first',
    '已登录 Google 账号（{who}）': 'Signed in to Google ({who})',
    '这台电脑上的': 'on this computer',
    '挑一家模型服务，填它的 API Key。之后在模型中心能再加别家。': 'Pick a model provider and enter its API key. You can add others in Model Hub later.',
    '智谱': 'Zhipu',
    '通义千问': 'Qwen',
    '{name} 的 API Key': '{name} API key',
    '先填 API Key': 'Enter the API key first',
    '这个 Key 没列出可用的文本模型': 'This key didn’t list any text models',
    '已接上 {name} · {n} 个模型': { one: '{name} connected · {n} model', other: '{name} connected · {n} models' },
    '已接上 {name}': '{name} connected',
    '图像、视频、配音、音乐都从这里出。两种接法选一个。': 'Images, video, voice and music all come from here. Choose one way to connect.',
    'Gemini API Key': 'Gemini API key',
    'Google 云（Vertex）': 'Google Cloud (Vertex)',
    '选一份 Google 云服务账号的 JSON 密钥文件（项目 ID 就在里面）。': 'Choose a Google Cloud service account JSON key file (it includes the project ID).',
    '去 Google AI Studio 拿 Key': 'Get a key in Google AI Studio',
    '选择 JSON 文件…': 'Choose JSON file…',
    'Google 不认这个凭据': 'Google didn’t accept this credential',
    '媒体服务没导入成功': 'Couldn’t import the media service',
    '这不是一份服务账号 JSON': 'That isn’t a service account JSON file',
    '已接上 Gemini API Key（尾号 {tail}）': 'Gemini API key connected (ending in {tail})',
    '已接上 Google 云（{project}）': 'Google Cloud connected ({project})',
    '已接上媒体服务': 'Media service connected',
    '这个版本的客户端还不能在这里设置分页': 'This version of the app can’t set up pages here',
    '出门在外也要用吗': 'Use it when you’re away too?',
    '不在同一个网络时，手机要经一个公网地址连回这台电脑。': 'When you’re not on the same network, your phone reaches this computer through a public address.',
    '要，给我一个临时地址': 'Yes, give me a temporary URL',
    '马上能用、不用注册；服务端重启后地址会变。': 'Works right away with no sign-up. The URL changes when the server restarts.',
    '先不用，只在家里用': 'Not now, just at home',
    '手机和这台电脑在同一个网络里才连得上。之后在设置里随时打开。': 'Your phone can connect only on the same network as this computer. Turn it on anytime in Settings.',
    '其它方式': 'Other options',
    '自己的域名、反向代理': 'Your own domain, reverse proxy',
    '地址固定，需要一个托管在 Cloudflare 的域名。': 'A fixed URL. Needs a domain hosted on Cloudflare.',
    '隧道令牌 eyJ…': 'Tunnel token eyJ…',
    '隧道的 Public Hostname 服务填 http://localhost:{port}。': 'Set the tunnel’s Public Hostname service to http://localhost:{port}.',
    '正在申请地址…': 'Getting a URL…',
    '用手机扫一下': 'Scan with your phone',
    '打开 bridge App，首屏点「扫码连接」；没装 App 就用相机扫，会打开网页版。': 'Open The Bridge app and tap Scan to connect on the first screen. Without the app, scan with the camera to open the web version.',
    '先不连，进入 bridge': 'Skip and open The Bridge',
    '配对二维码': 'Pairing QR code',
    '扫码连接': 'Scan to connect',
    '这个版本的服务端还不支持扫码连接：用下面「访问信息」里的访问令牌登录。': 'This server version doesn’t support scan to connect yet. Sign in with the access token under Access details below.',
    '以成员身份登录 · 刚刚': 'Signed in as a member · just now',
    '以管理员身份登录 · 刚刚': 'Signed in as admin · just now',
    '已连接': 'Connected',
    '{t} 后换新码，只能用一次。只给你自己的手机扫。': 'New code in {t}. Works once. Only scan it with your own phone.',
    '等手机扫码': 'Waiting for your phone',
    '令牌、地址、别的电脑': 'Token, addresses, other computers',
    '令牌与地址': 'Token and addresses',
    '本机服务端还没设置好': 'The local server isn’t set up yet',
    '局域网': 'Local network',
    '安卓 App': 'Android app',
    '装桌面客户端，第一次打开选「连接已有的服务器」，用访问令牌登录。': 'Install the desktop app, choose Connect to an existing server the first time you open it, and sign in with the access token.',
    '改完点「保存并重启服务」；没改的保持原样。分页的登录在 bridge 的设置里管。': 'Click Save and restart the server when you’re done. Anything you don’t change stays as it is. Page sign-ins are managed in The Bridge’s Settings.',
    '留空就保持现在的 Claude 认证。': 'Leave this blank to keep the current Claude sign-in.',
    '还没配 Claude 认证：填一个订阅令牌或 API Key。': 'Claude isn’t set up yet. Enter a subscription token or API key.',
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
