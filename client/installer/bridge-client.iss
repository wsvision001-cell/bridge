; bridge-client 安装包（Inno Setup 6）
;
; 产出一个 exe：bridge-client-setup-<版本>.exe。
;
; 2026-10-21 起以「桌面客户端」为主体（中继并进服务端，「成为客户端 / 成为服务端」二选一下线）：
; 客户端始终装；「同时在本机装 bridge 服务端」是可选组件（app-server + runtime，见 build\stage.ps1）。
;
; 两条刻意的决定：
;
; 1. **免管理员**（PrivilegesRequired=lowest）。装进 %LOCALAPPDATA%\Programs，
;    不写注册表 HKLM、不装服务。在公司电脑、没有本机管理员权限的机器上照样能装——
;    这正是"带到另一台电脑"最常见的场景。
;
; 2. **程序目录与数据目录分开**。
;      程序 %LOCALAPPDATA%\Programs\bridge-client   ← 升级时整个替换
;      数据 %LOCALAPPDATA%\bridge-client            ← 连接的服务器、设备令牌、本机服务端的会话与工作空间，升级不动
;    卸载默认只删程序，数据留着；要一起清得在卸载时勾选。

#define AppName "bridge-client"
; 对用户显示的正式名称：开始菜单 / 桌面快捷方式、「应用和功能」、安装向导标题。必须与 build\stage.ps1 的 -ProductName
; （写进 bridge-client.exe 版本信息的产品名）一致——Electron 发通知时按 exe 的产品名在开始菜单根目录找
; <产品名>.lnk，找不到对得上的就自己建一张（以前产品名是 Electron 默认值，于是开始菜单里多出一张「Electron.lnk」）。
; 发行渠道身份（产品名、AppUserModelID）由 make-installer.ps1 从 staging 的 version.json 读出来经 /D 传进来——
; 单一来源是 build\stage.ps1 的 -ProductName / -AppUserModelId（壳也读同一份 version.json）。下面是单独跑 ISCC 时的兜底，
; 与 stage.ps1 的默认值一致。
#ifndef AppDisplayName
  #define AppDisplayName "Bridge"
#endif
; AppUserModelID：Windows 的 toast 只认「开始菜单里带同一 ID 的快捷方式」当发送者，必须与壳 setAppUserModelId 的一致
#ifndef AppUserModelId
  #define AppUserModelId "io.github.claude-bridge"
#endif
; 通知激活器 CLSID：与 desktop/main.cjs 的 TOAST_ACTIVATOR_CLSID 同一个（写在快捷方式上，Electron 认这张就不再自建）
#define ToastClsid "4AE85FCE-A5CA-480A-B2F3-B39D2240F538"
#define AppPublisher "bridge"
#ifndef StageDir
  #define StageDir "..\dist\stage"
#endif

; 版本号由 make-installer.ps1 通过 /DAppVersion=... 传进来；单独跑时给个占位。
#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif

[Setup]
AppId={{7B3C1E42-9A6D-4F58-8C21-BD5E4A0F91C7}
AppName={#AppDisplayName}
AppVersion={#AppVersion}
AppVerName={#AppDisplayName} {#AppVersion}
AppPublisher={#AppPublisher}
DefaultDirName={localappdata}\Programs\bridge-client
DefaultGroupName=bridge-client
DisableProgramGroupPage=yes
DisableDirPage=auto
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=bridge-client-setup-{#AppVersion}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayName={#AppDisplayName} {#AppVersion}
; 安装包自身与「应用和功能」里的图标：bridge 月桥标记（与快捷方式 / 任务栏 / 安卓 / 官网同一枚）。
; 图标缺失时不强求（与 make-installer 的「有才带进 staging」一致），免得编译直接失败。
#if FileExists(AddBackslash(SourcePath) + "assets\bridge-client.ico")
SetupIconFile=assets\bridge-client.ico
UninstallDisplayIcon={app}\installer\bridge-client.ico
#endif
; 安装期间若程序在跑，提示用户关掉，别把文件占住。
CloseApplications=yes
RestartApplications=no
; 两个安装器同时动程序目录，后来的会把前一个装到一半的当成断电残留去还原。静默时后来的那个以 1 退出
SetupMutex=bridge-client-setup-7B3C1E42-9A6D-4F58-8C21-BD5E4A0F91C7

[Languages]
Name: "chinese"; MessagesFile: "compiler:Default.isl"

[Types]
; 第一项是默认类型。默认「客户端 + 本机服务端」：第一次接触 bridge 的人手里多半没有服务器（公开渠道只发这个安装包），
; 照默认一路下一步，打开后就能选「用这台电脑当服务器」，不再是死路；只连 VPS 的人选第二项。
; 升级时 Inno 沿用上一次的类型 / 组件，已经装成「仅桌面客户端」的电脑不受这个默认值影响（老安装见 [Code] InitializeWizard）。
Name: "full"; Description: "桌面客户端 + 本机服务端（推荐：这台电脑自己就能当 bridge 服务器，也照样能连别处的服务器）"
Name: "client"; Description: "仅桌面客户端（已有 VPS 或别处的 bridge 服务器，这台电脑只作为设备接入）"
Name: "custom"; Description: "自定义"; Flags: iscustom

[Components]
Name: "client"; Description: "桌面客户端"; Types: client full custom; Flags: fixed
Name: "server"; Description: "同时在本机安装 Bridge 服务端"; Types: full

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "快捷方式:"
; 基础默认不勾（只装客户端、静默安装）；全新安装且装了本机服务端时，任务页上默认勾上（[Code] CurPageChanged，S1-3）——
; 这台电脑要当服务器，开机就得在线。升级沿用上一次的选择（App 里关过的除外，见 StartupShortcutWanted）。
; 说明文字按组件换：只装客户端的人看不到「服务端随之启动」（[Code] UpdateStartupCaption）。
#define StartupCaption "开机自动启动（静默在托盘待命）"
#define StartupCaptionServer "开机自动启动（静默在托盘待命；用这台电脑当服务器时，服务端随之启动，手机随时连得上）"
Name: "startup"; Description: "{#StartupCaption}"; GroupDescription: "启动:"; Flags: unchecked

[Files]
; node_modules 里文件极多，用 recursesubdirs + createallsubdirs。
; 始终安装：Electron 壳、agent、bridge 源码与精简 node-pty（设备执行层与终端要用）。
Source: "{#StageDir}\desktop\*"; DestDir: "{app}\desktop"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#StageDir}\agent\*"; DestDir: "{app}\agent"; Flags: ignoreversion recursesubdirs createallsubdirs
; Web Bridge 浏览器扩展：用户在自己的 Edge / Chrome 里「加载解压缩的扩展」选 {app}\web-bridge
Source: "{#StageDir}\web-bridge\*"; DestDir: "{app}\web-bridge"; Flags: ignoreversion recursesubdirs createallsubdirs skipifsourcedoesntexist
Source: "{#StageDir}\app-core\*"; DestDir: "{app}\app"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#StageDir}\installer\*"; DestDir: "{app}\installer"; Flags: ignoreversion recursesubdirs createallsubdirs skipifsourcedoesntexist
; 可选：本机服务端（前端、完整依赖、便携 Node）。
Source: "{#StageDir}\app-server\*"; DestDir: "{app}\app"; Components: server; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#StageDir}\runtime\*"; DestDir: "{app}\runtime"; Components: server; Flags: ignoreversion recursesubdirs createallsubdirs
; 必须是装进 {app} 的最后一个文件：它在，就表示程序目录里是完整的一版（见 [Code] 的 RecoverInterrupted）。
Source: "{#StageDir}\version.json"; DestDir: "{app}"; Flags: ignoreversion
; 装前清场脚本：只打进安装器数据（dontcopy），PrepareToInstall 解到 {tmp} 执行。
Source: "kill-stale.ps1"; Flags: dontcopy

[InstallDelete]
; 本节先于拷贝执行，Inno 回滚时不还原。安装失败后能回到旧版，靠的是 [Code] 里装前做的快照：
; 这里新增 {app} 下的路径时，要落在 SnapshotOldFiles 列的范围内（installer/upgrade.test.mjs 会查）。
; 覆盖升级前先清掉旧版留在程序目录里、新版已经不带的东西（Inno 默认只覆盖、不删多余文件）：
; · app\modules / app\harness / app\mcp-media.mjs —— 安装包模块化之后四个功能扩展改由离线包装进数据目录；
;   旧文件留着会被 bridge 当成「主程序内置」的扩展加载（registry 内置优先），版本对不上。
; · app\public\app —— 前端整目录换新：旧 hash chunk（含旧版扩展的）不再留着占地方。
; · app\src —— 源码整目录换新：删掉的模块（中继、agy……）别留着被 import 到。
; · host\ / launcher\ / agent 里的老脚本 —— 中继并进服务端、「成为客户端」链路下线后不再随包。
Type: filesandordirs; Name: "{app}\app\modules"
Type: filesandordirs; Name: "{app}\app\harness"
Type: files; Name: "{app}\app\mcp-media.mjs"
Type: filesandordirs; Name: "{app}\app\public\app"
Type: filesandordirs; Name: "{app}\app\src"
Type: filesandordirs; Name: "{app}\host"
Type: filesandordirs; Name: "{app}\launcher"
Type: files; Name: "{app}\agent\pair.mjs"
Type: files; Name: "{app}\agent\preflight.mjs"
Type: files; Name: "{app}\agent\profile.mjs"
Type: files; Name: "{app}\agent\role.mjs"
Type: files; Name: "{app}\agent\run.mjs"
Type: files; Name: "{app}\agent\start.mjs"
; 旧版内嵌的 Claude Code 可执行文件（SDK 平台包里的 claude.exe，约 270MB）：新版不再随包（开源路线 2.2），本机服务端首启用
; 这台电脑已装的 Claude Code 或从官方源下到数据根（bridge 的 src/runtime/claude-cli.mjs）。留着既占地方、版本还会和新 SDK 对不上。
Type: filesandordirs; Name: "{app}\app\node_modules\@anthropic-ai\claude-agent-sdk-*"
; 这次没勾本机服务端（以前装过）：把它的那部分收掉，只留始终安装的源码与 node-pty。
Type: filesandordirs; Name: "{app}\runtime"; Components: not server
Type: filesandordirs; Name: "{app}\app\public"; Components: not server
Type: filesandordirs; Name: "{app}\app\node_modules"; Components: not server
Type: files; Name: "{app}\app\package.json"; Components: not server
Type: files; Name: "{app}\app\package-lock.json"; Components: not server
Type: files; Name: "{app}\app\bridge-build.json"; Components: not server
; 壳目录已切换为 resources\app.asar + app.asar.unpacked，并裁剪了语言包与 default_app.asar：
; 覆盖升级前必须把旧版的散文件目录 resources\app 清掉（Electron 优先加载 resources\app 高于 app.asar，留着会导致升级后仍跑旧壳），
; 同时清掉旧版留下的 50+ 国全量 locales，再拷入精简版。
Type: filesandordirs; Name: "{app}\desktop\resources\app"
Type: filesandordirs; Name: "{app}\desktop\resources\app.asar.unpacked"
Type: files; Name: "{app}\desktop\resources\default_app.asar"
Type: filesandordirs; Name: "{app}\desktop\locales"
; 扩展离线包清单（make-installer 写进 staging 的 installer\modules.json）：这一版没带就别让上一版的留着被 StageServerDist 读到。
Type: files; Name: "{app}\installer\modules.json"
; 本机服务端随包带的手机 App（stage.ps1 的 BRIDGE_STAGE_WITH_APK，开源路线 S1-4）：每版一个文件名，旧版的留着只占地方
; （服务端只发 ≤ 自己版本号的最高一版，新的那份由这次安装放进来）。
Type: files; Name: "{app}\app\ClaudeBridge-offline-*.apk"
; 旧名快捷方式（2026-10-21 起统一叫 {#AppDisplayName}、放开始菜单根目录，不再建 bridge-client 文件夹）。
; 开始菜单根目录那张「Electron.lnk」只删指向本程序的，见 [Code] RemoveStrayElectronShortcut。
Type: filesandordirs; Name: "{userprograms}\bridge-client"
Type: files; Name: "{userdesktop}\bridge-client.lnk"
Type: files; Name: "{userstartup}\bridge-client.lnk"
; 2026-11-21 产品显示名 Claude Bridge → Bridge：旧名的三张快捷方式（都指向同一个 exe）换成新名。桌面与开机自启只在这次
; 会建新名那张时才删旧的，条件与下面 [Icons] 对应条目一致——不建新的就别动用户原有的，免得自启被悄悄撤掉。
Type: files; Name: "{userprograms}\Claude Bridge.lnk"
Type: files; Name: "{userdesktop}\Claude Bridge.lnk"; Tasks: desktopicon
Type: files; Name: "{userstartup}\Claude Bridge.lnk"; Tasks: startup; Check: StartupShortcutWanted

[Icons]
; AppUserModelID 必须与 desktop/main.cjs 的 APP_USER_MODEL_ID 一致：Windows 的 toast
; 只认「开始菜单里带同一 ID 的快捷方式」当发送者，对不上任务通知就静默发不出来。
; 主快捷方式放开始菜单根目录（{userprograms}，即 Electron 查的 FOLDERID_Programs）、名字 = exe 产品名、带同一个
; 通知激活器 CLSID、起始目录 = exe 所在目录：四样都对得上，Electron 发通知时就认这张，不再另建「<产品名>.lnk」。
; 卸载入口走「设置 › 应用」，开始菜单里不再单放一张卸载快捷方式。
Name: "{userprograms}\{#AppDisplayName}"; Filename: "{app}\desktop\bridge-client.exe"; WorkingDir: "{app}\desktop"; IconFilename: "{app}\installer\bridge-client.ico"; AppUserModelID: "{#AppUserModelId}"; AppUserModelToastActivatorCLSID: "{#ToastClsid}"; Comment: "{#AppDisplayName}"
; Web Bridge 扩展文件夹：开始菜单搜「Web Bridge」就能打开（托盘「把 Web Bridge 装到浏览器…」是带引导的入口）
Name: "{userprograms}\Web Bridge 浏览器扩展"; Filename: "{app}\web-bridge"; Comment: "Web Bridge"; Check: WebBridgeShipped
Name: "{userdesktop}\{#AppDisplayName}"; Filename: "{app}\desktop\bridge-client.exe"; WorkingDir: "{app}\desktop"; IconFilename: "{app}\installer\bridge-client.ico"; Tasks: desktopicon; AppUserModelID: "{#AppUserModelId}"
; 开机自启走静默模式（--hidden）：不弹主窗、托盘待命，热键/托盘随时唤出。
; Check：用户在 App 里关过开机自启，升级沿用上一次的任务时不把它建回来（StartupShortcutWanted）。
Name: "{userstartup}\{#AppDisplayName}"; Filename: "{app}\desktop\bridge-client.exe"; Parameters: "--hidden"; WorkingDir: "{app}\desktop"; Tasks: startup; Check: StartupShortcutWanted; AppUserModelID: "{#AppUserModelId}"

[Registry]
; Electron 发第一条通知时把通知激活器（上面快捷方式上的 CLSID）登记在 HKCU\Software\Classes\CLSID 下；卸载时一并清掉。
Root: HKCU; Subkey: "Software\Classes\CLSID\{{{#ToastClsid}}"; Flags: uninsdeletekey

[Run]
; 装完直接进图形界面：首次打开会问连哪台服务器（VPS 地址，或本机服务端）。
Filename: "{app}\desktop\bridge-client.exe"; Description: "启动 {#AppDisplayName}（首次会问你连哪台服务器，或把这台电脑设成服务器）"; Flags: postinstall nowait skipifsilent

[UninstallDelete]
; 程序目录下由运行时生成的东西，卸载时一并清掉。
Type: filesandordirs; Name: "{app}\app\uploads"
Type: filesandordirs; Name: "{app}\.previous"
Type: filesandordirs; Name: "{app}\app\media"

[Messages]
; 用户守在窗口前点更新时，安装器以 /SILENT 运行，只露出这一页进度（desktop/main.cjs 的 launchInstallerNow）
SetupWindowTitle=安装 %1
WizardInstalling=正在安装
InstallingLabel=正在安装 [name]，请稍候。安装完成前请勿启动 [name]。
StatusClosingApplications=正在关闭应用程序…
StatusCreateDirs=正在创建目录…
StatusExtractFiles=正在写入文件…
StatusCreateIcons=正在创建快捷方式…
StatusCreateRegistryEntries=正在写入注册表…
StatusSavingUninstall=正在保存卸载信息…
StatusRunProgram=正在完成安装…
StatusRollback=正在撤销更改…
ButtonCancel=取消
SetupAppTitle=安装程序
SetupAppRunningError=检测到 %1 正在运行。%n%n请先将其关闭，再点击“确定”继续；点击“取消”则退出。
ExitSetupTitle=退出安装
ExitSetupMessage=安装尚未完成。现在退出，此次安装不会生效。%n%n是否退出？

[Code]
var
  // 旧版快照所在的安装目录：快照做好、旧版从这一刻起可以动时才赋值；新版装好（ssPostInstall）后清空。
  // 退出时还不为空 = 没装成，要还原。记下目录而不是现取 {app}：交互安装时可以退回去改目录再来
  SnapshotApp: String;
  PurgeDataCheckBox: TNewCheckBox;
  // 任务页「开机自动启动」的默认值是按哪种组件选择套的（'server' / 'client'；空 = 还没套过）
  StartupDefaultFor: String;
  // 这次是全新、非静默安装，用户在任务页上看着这个默认值做的决定（RecordStartupChoice 据此记给桌面壳）
  StartupOffered: Boolean;
  // 任务页（非静默）显示过：「开机自动启动」勾不勾是用户这次看着定的（StartupShortcutWanted 据此不再看 App 的标记）
  StartupPageShown: Boolean;
  // 升级时已按「App 里关过」把任务页上的勾去掉一次（之后用户自己再勾上算重新打开）
  StartupAppOffApplied: Boolean;

// 老安装（2026-10-21 之前）在数据目录留了 role.json：{ role: 'server' | 'client', attachRoot? }。
function LegacyRole(): String;
var
  Content: AnsiString;
begin
  Result := '';
  if LoadStringFromFile(ExpandConstant('{localappdata}\bridge-client\config\role.json'), Content) then
    Result := String(Content);
end;

// 附着形态（连这台电脑上已有的 bridge 工程，role.json 带 attachRoot）也写着 role:server——它不用本包的服务端组件（S5）。
function LegacyRoleIsAttach(): Boolean;
begin
  Result := Pos('"attachRoot"', LegacyRole()) > 0;
end;

// 选过「成为服务端」的老安装：升级时继续装本机服务端。
function LegacyRoleIsServer(): Boolean;
begin
  Result := (Pos('"server"', LegacyRole()) > 0) and not LegacyRoleIsAttach();
end;

// 本机服务端真的设置过（数据根里有它的 config.json）。
function ManagedServerConfigured(): Boolean;
begin
  Result := FileExists(ExpandConstant('{localappdata}\bridge-client\data\config.json'));
end;

// 上一次安装记下的组件（Inno 写在本程序的卸载注册表项里；GetPreviousData 读不到这个内置值）。
function PreviousComponents(): String;
var
  Value: String;
begin
  Result := '';
  if RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{7B3C1E42-9A6D-4F58-8C21-BD5E4A0F91C7}_is1',
    'Inno Setup: Selected Components', Value) then
    Result := Value;
end;

// 上一次安装记下的任务（升级时 Inno 沿用它；读不到这个值 = 全新安装）
function PreviousTasksRecorded(): Boolean;
var
  Value: String;
begin
  Result := RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{7B3C1E42-9A6D-4F58-8C21-BD5E4A0F91C7}_is1',
    'Inno Setup: Selected Tasks', Value);
end;

function JsonBool(B: Boolean): String;
begin
  if B then Result := 'true' else Result := 'false';
end;

// 用户在 App 里（设置 › 通用、本机服务端完成页）关过开机自启：desktop/autostart.cjs 关掉时写这个标记、打开时清掉。
function StartupTurnedOffInApp(): Boolean;
begin
  Result := FileExists(ExpandConstant('{localappdata}\bridge-client\config\autostart-off.json'));
end;

// [Icons] 启动文件夹快捷方式的 Check。升级默认沿用上一次的任务（自动更新走 /VERYSILENT、不带 /TASKS），
// 不看 App 的标记就会把用户在 App 里关掉的自启悄悄建回来。任务页显示过时，勾不勾是用户这次看着定的（App 关过的已先去掉勾）。
function StartupShortcutWanted(): Boolean;
begin
  Result := StartupPageShown or not StartupTurnedOffInApp();
end;

// [Icons]「Web Bridge 浏览器扩展」的 Check：stage 没带扩展（skipifsourcedoesntexist）就别建一张指向空目录的快捷方式。
function WebBridgeShipped(): Boolean;
begin
  Result := FileExists(ExpandConstant('{app}\web-bridge\manifest.json'));
end;

// 任务页「开机自动启动」那一行的说明按组件换：装了本机服务端才提「服务端随之启动」，只装客户端的人别误以为装了服务端。
procedure UpdateStartupCaption();
var
  I: Integer;
  Caption, Want: String;
begin
  if WizardIsComponentSelected('server') then Want := '{#StartupCaptionServer}' else Want := '{#StartupCaption}';
  for I := 0 to WizardForm.TasksList.Items.Count - 1 do
  begin
    Caption := WizardForm.TasksList.ItemCaption[I];
    if (Caption = '{#StartupCaption}') or (Caption = '{#StartupCaptionServer}') then
      WizardForm.TasksList.ItemCaption[I] := Want;
  end;
end;

// 开机自启默认值（S1-3 / D11）：全新安装、装了本机服务端 → 默认勾「开机自动启动」；只装客户端 → 默认不勾。
// 进任务页时按当前组件套一次；用户在任务页上自己改过的不动，除非回到组件页换了类型（再按新类型套）。
// 升级（卸载项里记着上一次的任务）沿用上一次的选择；静默安装不碰（基础默认不勾，由桌面壳在本机服务端第一次设置好时补上）。
// 两种情况下都先看 App 的标记：在 App 里关过开机自启的，任务页上默认不勾（用户这次再亲手勾上才算重新打开）。
procedure CurPageChanged(CurPageID: Integer);
var
  Want: String;
begin
  if (CurPageID <> wpSelectTasks) or WizardSilent() then exit;
  StartupPageShown := True;
  UpdateStartupCaption();
  if PreviousTasksRecorded() then
  begin
    if StartupTurnedOffInApp() and not StartupAppOffApplied then
    begin
      StartupAppOffApplied := True;
      WizardSelectTasks('!startup');
    end;
    exit;
  end;
  StartupOffered := True;
  if WizardIsComponentSelected('server') then Want := 'server' else Want := 'client';
  if Want = StartupDefaultFor then exit;
  StartupDefaultFor := Want;
  if (Want = 'server') and not StartupTurnedOffInApp() then WizardSelectTasks('startup') else WizardSelectTasks('!startup');
end;

// 记下全新安装时任务页上「开机自动启动」的结果，给桌面壳看（desktop/autostart.cjs 的 readInstallerChoice）：
// 用户在这里明确取消了，壳在本机服务端第一次设置好时就不替他打开。只在装了本机服务端时记——只装客户端时任务页本来就
// 默认不勾，那不是他在「这台电脑当服务器」语境下的决定（之后照壳的提示重装补上服务端组件属于升级，不会重写这里）。
// 升级 / 静默安装不写（不覆盖第一次装时记下的决定）。
// 另外：任务页上亲手勾着「开机自动启动」装完的，清掉 App 的「关过」标记（两边说法一致，以后升级照常沿用）。
procedure RecordStartupChoice();
var
  Dir: String;
  Lines: TArrayOfString;
begin
  Dir := ExpandConstant('{localappdata}\bridge-client\config');
  if StartupPageShown and WizardIsTaskSelected('startup') then DeleteFile(Dir + '\autostart-off.json');
  if not StartupOffered or not WizardIsComponentSelected('server') then exit;
  ForceDirectories(Dir);
  SetArrayLength(Lines, 1);
  Lines[0] := '{"startup":' + JsonBool(WizardIsTaskSelected('startup')) + ',"explicit":true,"server":true}';
  SaveStringsToUTF8FileWithoutBOM(Dir + '\installer.json', Lines, False);
end;

procedure InitializeWizard();
begin
  // 附着形态的电脑被 10-21 那一版误装上了本机服务端组件（role.json 也写着 server）：它根本用不到——本机服务端从没设置过时
  // 收掉（[InstallDelete] 里「not server」那几行清程序目录，数据目录不动）
  if LegacyRoleIsAttach() and not ManagedServerConfigured() then
  begin
    WizardSelectComponents('!server');
    exit;
  end;
  // 上一次装过这个版本的安装包：Inno 自己沿用上次的类型与组件，不替人改
  if PreviousComponents() <> '' then exit;
  // 从「二选一」时代升级上来（那时没有组件记录）：老「成为服务端」继续装本机服务端；
  // 老「成为客户端」照旧只装客户端（默认类型改成了「客户端 + 本机服务端」，别给它们平白多装 200MB）
  if LegacyRoleIsServer() then
    WizardSelectComponents('server')
  else if LegacyRole() <> '' then
    WizardSelectComponents('!server');
end;

// 安装包带了扩展离线包清单（make-installer 写的 installer\modules.json，单行 {"buildId":…,"modules":{…}}）：
// 去掉外层花括号，作为 latest.json 里的一行成员并进去（S10-2）——本机服务端由此知道这一版扩展包的文件名、sha256 与镜像。
// 不是这个形状（没有 / 读不出 / 被改坏）就不并，latest.json 照旧只有安装包。
function ModulesManifestLine(): String;
var
  Raw: AnsiString;
  S: String;
begin
  Result := '';
  if not LoadStringFromFile(ExpandConstant('{app}\installer\modules.json'), Raw) then exit;
  S := Trim(String(Raw));
  if (Length(S) < 20) or (Copy(S, 1, 12) <> '{"buildId":"') or (S[Length(S)] <> '}') or (Pos('"modules":{', S) = 0) then exit;
  Result := '  ' + Copy(S, 2, Length(S) - 2) + ',';
end;

// 装了本机服务端：把安装器自己留一份到本机服务端的发版目录（数据根\client-dist）并写 latest.json——
// 连这台本机服务端的其它设备（比如家里另一台电脑）就能从这里拿到同版本的客户端更新
// （服务端 runtime/client-release.mjs 读这个目录）。size 写 0 没关系：发包时现 stat。
procedure StageServerDist();
var
  DistDir, SetupCopy, Sha, ModsLine: String;
  Lines: TArrayOfString;
  Found: TFindRec;
  N: Integer;
begin
  if not WizardIsComponentSelected('server') then exit;
  DistDir := ExpandConstant('{localappdata}\bridge-client\data\client-dist');
  ForceDirectories(DistDir);
  // 每次升级都按版本号复制一份（约 200MB），旧的从来没人清（S10）：只留这一版
  if FindFirst(DistDir + '\bridge-client-setup-*.exe', Found) then
  begin
    try
      repeat
        if CompareText(Found.Name, 'bridge-client-setup-{#AppVersion}.exe') <> 0 then
          DeleteFile(DistDir + '\' + Found.Name);
      until not FindNext(Found);
    finally
      FindClose(Found);
    end;
  end;
  SetupCopy := DistDir + '\bridge-client-setup-{#AppVersion}.exe';
  if not CopyFile(ExpandConstant('{srcexe}'), SetupCopy, False) then exit;
  Sha := GetSHA256OfFile(SetupCopy);
  ModsLine := ModulesManifestLine();
  if ModsLine <> '' then SetArrayLength(Lines, 9) else SetArrayLength(Lines, 8);
  Lines[0] := '{';
  Lines[1] := '  "version": "{#AppVersion}",';
  Lines[2] := '  "file": "bridge-client-setup-{#AppVersion}.exe",';
  Lines[3] := '  "size": 0,';
  Lines[4] := '  "sha256": "' + Lowercase(Sha) + '",';
  Lines[5] := '  "downloadPath": "/api/device/client/download",';
  N := 6;
  if ModsLine <> '' then
  begin
    Lines[N] := ModsLine;
    N := N + 1;
  end;
  Lines[N] := '  "notes": "本机服务端安装器暂存的同版本安装包。"';
  Lines[N + 1] := '}';
  SaveStringsToUTF8FileWithoutBOM(DistDir + '\latest.json', Lines, False);
end;

// 开始菜单根目录的「Electron.lnk」：旧版 exe 的产品名还是 Electron 默认值，Electron 发系统通知时按产品名自建了这张
// 快捷方式（Windows 搜索里于是多出一个叫 Electron 的应用）。只删目标指向本程序的那张——别的 Electron 应用也可能叫这个名字。
procedure RemoveStrayElectronShortcut();
var
  LnkPath, Target, AppDir: String;
  Shell, Lnk: Variant;
begin
  LnkPath := ExpandConstant('{userprograms}\Electron.lnk');
  if not FileExists(LnkPath) then exit;
  try
    Shell := CreateOleObject('WScript.Shell');
    Lnk := Shell.CreateShortcut(LnkPath);
    Target := Lnk.TargetPath;
  except
    Log('Electron.lnk: cannot read shortcut');
    exit;
  end;
  AppDir := Lowercase(AddBackslash(ExpandConstant('{app}')));
  if Pos(AppDir, Lowercase(Target)) = 1 then
  begin
    if DeleteFile(LnkPath) then Log('Electron.lnk removed (pointed to ' + Target + ')');
  end;
end;

function GetCurrentProcessId(): DWORD;
  external 'GetCurrentProcessId@kernel32.dll stdcall';
function CreateHardLink(lpFileName, lpExistingFileName: String; lpSecurityAttributes: Longint): Longint;
  external 'CreateHardLinkW@kernel32.dll stdcall';

// —— 覆盖安装要么装成，要么回到完整的旧版 ——
// Inno 回滚只删它新建的文件：被覆盖的旧文件、[InstallDelete] 删掉的东西都不还原。所以装前给随包的每个文件在 {app}\.previous
// 里留一个硬链接（不占空间；Inno 替换文件是先删后改名，链接里的旧内容不受影响），没装成就逐个放回。
// version.json 兼作完成标记：快照做好后先删它，全部装完最后才写它。所以 .previous 与 version.json 同时在 = 快照没用上或
// 已经用完，删掉即可；只有 .previous = 装到一半，里面是仅存的旧版。断电、被结束也按这个判断。

procedure ListDir(const Dir: String; Files, Dirs: TStringList);
var
  Found: TFindRec;
begin
  if not FindFirst(Dir + '\*', Found) then exit;
  try
    repeat
      if (Found.Attributes and FILE_ATTRIBUTE_DIRECTORY) = 0 then
        Files.Add(Found.Name)
      // 目录联接不跟进去：那不是安装包放的
      else if (Found.Name <> '.') and (Found.Name <> '..') and ((Found.Attributes and $400) = 0) then
        Dirs.Add(Found.Name);
    until not FindNext(Found);
  finally
    FindClose(Found);
  end;
end;

// 杀毒软件扫描之类的短暂占用：最多等 3 秒。等满过一次之后不再等，免得大量文件被占时一个个等下去
var
  RetryUsedUp: Boolean;

function DeleteWithRetry(const Path: String): Boolean;
var
  I: Integer;
begin
  Result := not FileExists(Path) or DeleteFile(Path);
  for I := 1 to 6 do
  begin
    if Result or RetryUsedUp then exit;
    Sleep(500);
    Result := not FileExists(Path) or DeleteFile(Path);
  end;
  RetryUsedUp := not Result;
end;

// 返回空 = 成功；否则是做不成的那个文件
function SnapshotFile(const App, Rel: String): String;
var
  Source, Link: String;
begin
  Result := '';
  Source := App + '\' + Rel;
  if not FileExists(Source) then exit;
  Link := App + '\.previous\' + Rel;
  // 装在不支持硬链接的盘上（exFAT 等）就实打实复制一份
  if (CreateHardLink(Link, Source, 0) = 0) and not CopyFile(Source, Link, True) then Result := Rel;
end;

function SnapshotDir(const App, Rel: String): String;
var
  Files, Dirs: TStringList;
  I: Integer;
begin
  Result := '';
  if not DirExists(App + '\' + Rel) then exit;
  Files := TStringList.Create;
  Dirs := TStringList.Create;
  try
    ListDir(App + '\' + Rel, Files, Dirs);
    if not ForceDirectories(App + '\.previous\' + Rel) then Result := Rel;
    for I := 0 to Files.Count - 1 do
      if Result = '' then Result := SnapshotFile(App, Rel + '\' + Files[I]);
    for I := 0 to Dirs.Count - 1 do
      if Result = '' then Result := SnapshotDir(App, Rel + '\' + Dirs[I]);
  finally
    Files.Free;
    Dirs.Free;
  end;
end;

// 随包的全部内容，加上旧版随过、[InstallDelete] 会清掉的。app 下只列随包的那几项：很老的安装把用户数据也放在 app 里，不碰。
function SnapshotOldFiles(const App: String): String;
var
  Items: TStringList;
  Found: TFindRec;
  I: Integer;
begin
  Result := '';
  Items := TStringList.Create;
  try
    Items.Add('desktop');
    Items.Add('agent');
    Items.Add('web-bridge');
    Items.Add('installer');
    Items.Add('runtime');
    Items.Add('host');
    Items.Add('launcher');
    Items.Add('app\src');
    Items.Add('app\public');
    Items.Add('app\node_modules');
    Items.Add('app\modules');
    Items.Add('app\harness');
    if not ForceDirectories(App + '\.previous\app') then Result := '.previous';
    for I := 0 to Items.Count - 1 do
      if Result = '' then Result := SnapshotDir(App, Items[I]);
    Items.Clear;
    Items.Add('version.json');
    Items.Add('app\package.json');
    Items.Add('app\package-lock.json');
    Items.Add('app\bridge-build.json');
    Items.Add('app\mcp-media.mjs');
    if FindFirst(App + '\app\ClaudeBridge-offline-*.apk', Found) then
    try
      repeat
        Items.Add('app\' + Found.Name);
      until not FindNext(Found);
    finally
      FindClose(Found);
    end;
    for I := 0 to Items.Count - 1 do
      if Result = '' then Result := SnapshotFile(App, Items[I]);
  finally
    Items.Free;
  end;
end;

function SameContent(const A, B: String): Boolean;
begin
  Result := False;
  try
    Result := GetSHA256OfFile(A) = GetSHA256OfFile(B);
  except
    Log('cannot compare ' + A);
  end;
end;

// 只动快照里有的文件，一个一个来，不整目录删。返回 False = 有放不回去的，它还留在快照里
function RestoreDir(const App, Rel: String): Boolean;
var
  Files, Dirs: TStringList;
  Target: String;
  I: Integer;
begin
  Result := True;
  Files := TStringList.Create;
  Dirs := TStringList.Create;
  try
    ListDir(App + '\.previous' + Rel, Files, Dirs);
    ForceDirectories(App + Rel);
    for I := 0 to Files.Count - 1 do
    begin
      Target := Rel + '\' + Files[I];
      // 放在最后（见 RestoreSnapshot）
      if Target = '\version.json' then continue;
      if DeleteWithRetry(App + Target) and RenameFile(App + '\.previous' + Target, App + Target) then continue;
      // 被占用而删不掉的，多半正是它让安装中止、还没被换掉：内容就是旧版的，不用放
      if FileExists(App + Target) and SameContent(App + Target, App + '\.previous' + Target) then continue;
      Log('cannot restore ' + Target);
      Result := False;
    end;
    for I := 0 to Dirs.Count - 1 do
      if not RestoreDir(App, Rel + '\' + Dirs[I]) then Result := False;
  finally
    Files.Free;
    Dirs.Free;
  end;
end;

function RestoreSnapshot(const App: String): Boolean;
var
  Marker: String;
begin
  RetryUsedUp := False;
  Marker := App + '\version.json';
  // 回滚后还留着的只会是新版的那份：先撤掉完成标记，还原到一半再被打断时下次能接着来
  Result := DeleteWithRetry(Marker) and RestoreDir(App, '') and RenameFile(App + '\.previous\version.json', Marker);
  if Result then DelTree(App + '\.previous', True, True, True);
  if Result then Log('previous version restored') else Log('previous version NOT fully restored, kept in .previous');
end;

// 上次安装留下的 .previous：装到一半被打断的先还原，用完没删干净的删掉
// 返回 False = 旧版还没还原完。这时不能接着装：.previous 里是仅存的旧文件，再失败一次就回不去了
function RecoverInterrupted(const App: String): Boolean;
begin
  Result := True;
  if not DirExists(App + '\.previous') then exit;
  if not FileExists(App + '\version.json') and FileExists(App + '\.previous\version.json') then
    Result := RestoreSnapshot(App)
  else
    DelTree(App + '\.previous', True, True, True);
end;

// Dir 里（含子目录）随便一个文件的相对路径；没有文件返回空
function AnyFile(const Dir: String): String;
var
  Files, Dirs: TStringList;
  I: Integer;
begin
  Result := '';
  Files := TStringList.Create;
  Dirs := TStringList.Create;
  try
    ListDir(Dir, Files, Dirs);
    if Files.Count > 0 then Result := Files[0];
    for I := 0 to Dirs.Count - 1 do
      if Result = '' then
      begin
        Result := AnyFile(Dir + '\' + Dirs[I]);
        if Result <> '' then Result := Dirs[I] + '\' + Result;
      end;
  finally
    Files.Free;
    Dirs.Free;
  end;
end;

// 做快照并撤掉完成标记，从这里起旧版可以动了。返回空 = 可以装；否则是卡住的那一项，此时旧版还没有被改动
function BeginReplace(const App: String): String;
begin
  Result := '';
  if not FileExists(App + '\version.json') then
  begin
    // 全新安装：没有旧版可留
    if not FileExists(App + '\desktop\bridge-client.exe') and not DirExists(App + '\app\src') then exit;
    // 有旧版却没有版本文件（被删过）：补一份空的，好让完成标记照样成立。壳读到空的与读不到一样处理
    SaveStringToFile(App + '\version.json', '{}', False);
  end;
  // 上次的快照删不掉（有文件被占用）：混在一起就分不清哪份是这次的旧版
  Result := AnyFile(App + '\.previous');
  if Result = '' then Result := SnapshotOldFiles(App);
  RetryUsedUp := False;
  if (Result = '') and not DeleteWithRetry(App + '\version.json') then Result := 'version.json';
  if Result = '' then SnapshotApp := App
  else DelTree(App + '\.previous', True, True, True);
end;

procedure CommitReplace();
begin
  SnapshotApp := '';
  DelTree(ExpandConstant('{app}\.previous'), True, True, True);
end;

procedure AbandonReplace();
begin
  if SnapshotApp <> '' then RestoreSnapshot(SnapshotApp);
  SnapshotApp := '';
end;

// 让 kill-stale.ps1 的看守停手：之后打开的 Bridge 是装好的新版
procedure StopGuard();
begin
  SaveStringToFile(ExpandConstant('{tmp}\guard.stop'), '', False);
end;

// 安装中止、被取消、出错都会走到这里（Inno 已回滚完它自己写的文件）
procedure DeinitializeSetup();
begin
  AbandonReplace();
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    CommitReplace();
    StopGuard();
    StageServerDist();
    RemoveStrayElectronShortcut();
    RecordStartupChoice();
  end;
end;

// 装前清场：杀掉安装目录下还在跑的壳与孤儿 node（托盘应用点 × 只是隐藏；
// 旧版壳退出还会漏杀孙进程），否则升级必撞 "DeleteFile failed; code 5"。
// CloseApplications 的 Restart Manager 对托盘 + 子进程树关不干净，得自己来。
// 清完还有文件被占用就不装（返回说明，安装器以 7 退出）：这时什么都没动过，旧版照常可用。
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  App, Script, Common, Blocked: String;
  Busy: TArrayOfString;
  ResultCode, I: Integer;
  Free, Total, Need: Int64;
  Recovered: Boolean;
begin
  Result := '';
  App := ExpandConstant('{app}');
  // 交互安装退回去再来一次：先把上一次准备的撤掉
  AbandonReplace();
  ExtractTemporaryFile('kill-stale.ps1');
  Script := '-NoProfile -ExecutionPolicy Bypass -File "' + ExpandConstant('{tmp}\kill-stale.ps1') + '"';
  Common := ' -AppDir "' + App + '"'
    + ' -LogPath "' + ExpandConstant('{localappdata}\bridge-client\updates\kill-stale.log') + '"';
  if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
    Script + Common + ' -BusyPath "' + ExpandConstant('{tmp}\busy.txt') + '"', '',
    SW_HIDE, ewWaitUntilTerminated, ResultCode) then ResultCode := -1;
  Log('kill-stale exit=' + IntToStr(ResultCode));
  // 先于下面的各种拒绝：哪怕这次装不了，也要让上次被打断的旧版回来
  Recovered := RecoverInterrupted(App);
  // 3 = 有文件一直被占用。其它非 0（PowerShell 被策略禁了等）不拦：查不了占用不等于装不了
  if ResultCode = 3 then
  begin
    Result := '安装目录中的以下文件正被其他程序占用，本次未作任何更改。请关闭相关程序后重试。' + #13#10;
    if LoadStringsFromFile(ExpandConstant('{tmp}\busy.txt'), Busy) then
      for I := 0 to GetArrayLength(Busy) - 1 do Result := Result + #13#10 + Busy[I];
    exit;
  end;
  if not Recovered then
  begin
    Result := '上次安装未完成，恢复原来的版本时有文件正被其他程序占用。请重新启动电脑后再次安装，现有数据不受影响。';
    exit;
  end;
  // 装好之前新旧两版同时在盘上：解开后全套约 520 MB，只装客户端约 330 MB
  if WizardIsComponentSelected('server') then Need := 600 else Need := 400;
  if FileExists(App + '\version.json') and GetSpaceOnDisk64(App, Free, Total) and (Free < Need * 1024 * 1024) then
  begin
    Result := '磁盘可用空间不足，本次未作任何更改。请在安装 Bridge 的磁盘上至少留出 ' + IntToStr(Need) + ' MB 后重试。';
    exit;
  end;
  { 句柄释放有惯性，稍等再让 Inno 开始替换文件。 }
  Sleep(800);
  // 静默安装时屏幕上可能什么都没有，用户会再点一次图标：旧壳一起来就锁住 exe，把安装逼到中止。安装期间打开的一律收掉
  DeleteFile(ExpandConstant('{tmp}\guard.stop'));
  if FileExists(App + '\desktop\bridge-client.exe') then
    Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
      Script + Common + ' -GuardPid ' + IntToStr(GetCurrentProcessId()) + ' -StopPath "' + ExpandConstant('{tmp}\guard.stop') + '"', '',
      SW_HIDE, ewNoWait, ResultCode);
  Blocked := BeginReplace(App);
  if Blocked <> '' then
  begin
    StopGuard();
    Result := '无法备份安装目录中的以下文件，本次未作任何更改。文件可能正被其他程序占用，或安装路径过长。' + #13#10#13#10 + Blocked;
  end;
end;

// 卸载时问一句要不要连数据一起删。默认不删——设备登记、会话和工作空间比程序值钱。
function InitializeUninstall(): Boolean;
begin
  Result := True;
end;

procedure InitializeUninstallProgressForm();
begin
  PurgeDataCheckBox := TNewCheckBox.Create(UninstallProgressForm);
  PurgeDataCheckBox.Parent := UninstallProgressForm.InnerPage;
  PurgeDataCheckBox.Left := UninstallProgressForm.StatusLabel.Left;
  PurgeDataCheckBox.Top := UninstallProgressForm.StatusLabel.Top + ScaleY(40);
  PurgeDataCheckBox.Width := UninstallProgressForm.InnerPage.ClientWidth - ScaleX(40);
  PurgeDataCheckBox.Height := ScaleY(20);
  PurgeDataCheckBox.Caption := '同时删除本机数据（连接的服务器、设备令牌；装过本机服务端的还有它的会话与工作空间）';
  PurgeDataCheckBox.Checked := False;
end;

// 壳的「开机自动启动」（设置开关、本机服务端第一次设置好时的默认值）走 Electron 的 app.setLoginItemSettings：
// HKCU 的 Run 键里一项，值名 = AppUserModelID；StartupApproved\Run 下可能还有同名的启用状态。程序删了它们还在，
// 每次登录都去拉一个不存在的 exe——卸载时清掉。只清指向本安装目录的（同一 AUMID 的别处副本不碰）。
procedure RemoveLoginItem();
var
  Value: String;
begin
  if not RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', '{#AppUserModelId}', Value) then exit;
  if Pos(Lowercase(AddBackslash(ExpandConstant('{app}'))), Lowercase(Value)) = 0 then exit;
  RegDeleteValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', '{#AppUserModelId}');
  RegDeleteValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run', '{#AppUserModelId}');
  Log('login item removed: ' + Value);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then RemoveLoginItem();
  if (CurUninstallStep = usPostUninstall) and Assigned(PurgeDataCheckBox) and PurgeDataCheckBox.Checked then
  begin
    DelTree(ExpandConstant('{localappdata}\bridge-client'), True, True, True);
  end;
end;
