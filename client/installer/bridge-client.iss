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
Source: "{#StageDir}\version.json"; DestDir: "{app}"; Flags: ignoreversion
; 可选：本机服务端（前端、完整依赖、便携 Node）。
Source: "{#StageDir}\app-server\*"; DestDir: "{app}\app"; Components: server; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#StageDir}\runtime\*"; DestDir: "{app}\runtime"; Components: server; Flags: ignoreversion recursesubdirs createallsubdirs
; 装前清场脚本：只打进安装器数据（dontcopy），PrepareToInstall 解到 {tmp} 执行。
Source: "kill-stale.ps1"; Flags: dontcopy

[InstallDelete]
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
; 壳目录里历史留下的手工备份（main.cjs.bak-*、*.pre-*.bak，四十多个）与仓库早已删掉的 setup.html：新版不带，覆盖安装又不删多余文件。
Type: files; Name: "{app}\desktop\resources\app\*.bak"
Type: files; Name: "{app}\desktop\resources\app\*.bak-*"
Type: files; Name: "{app}\desktop\resources\app\setup.html"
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
Type: filesandordirs; Name: "{app}\app\media"

[Code]
var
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

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    StageServerDist();
    RemoveStrayElectronShortcut();
    RecordStartupChoice();
  end;
end;

// 装前清场：杀掉安装目录下还在跑的壳与孤儿 node（托盘应用点 × 只是隐藏；
// 旧版壳退出还会漏杀孙进程），否则升级必撞 "DeleteFile failed; code 5"。
// CloseApplications 的 Restart Manager 对托盘 + 子进程树关不干净，得自己来。
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Params: String;
  ResultCode: Integer;
begin
  Result := '';
  ExtractTemporaryFile('kill-stale.ps1');
  Params := '-NoProfile -ExecutionPolicy Bypass -File "' + ExpandConstant('{tmp}\kill-stale.ps1')
    + '" -AppDir "' + ExpandConstant('{app}') + '"'
    + ' -LogPath "' + ExpandConstant('{localappdata}\bridge-client\updates\kill-stale.log') + '"';
  Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), Params, '',
    SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Log('kill-stale exit=' + IntToStr(ResultCode));
  { 句柄释放有惯性，稍等再让 Inno 开始替换文件。 }
  Sleep(800);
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
