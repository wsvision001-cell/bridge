#!/bin/bash
# 组装 macOS 的 Bridge.app（Apple Silicon，瘦客户端），产物 client/dist/mac/Bridge.app。
#
# 与 Windows 那条链（stage.ps1 → pack-modules.mjs → make-installer.ps1）等价但轻得多：
#   · 只做瘦客户端：包里没有服务端、没有 app-server、没有便携 Node，也没有任何 agent 运行时；
#     所有模型请求都从局域网里别处的 bridge 服务端出去，这台 Mac 只是界面和「设备」。
#   · 构建就在 Mac 上跑，而那台 Mac 上没有 Node / Homebrew，所以这里只用系统自带的工具
#     （bash 3.2、curl、unzip、tar、ditto、plutil、PlistBuddy、sips、iconutil、codesign、xattr、openssl、shasum、git）。
#     需要 Node 才能算的东西（设备运行时的文件清单、图标母版）在开发机上预先算好、提交进了仓库，这里照单拷贝。
#   · 自用：默认临时签名（ad-hoc）、不公证；更新 = 提示有新版 + 手动替换。
#
# 用法：
#   bash client/build/stage-mac.sh            出 client/dist/mac/Bridge.app
#   BRIDGE_MAC_ZIP=1 bash client/build/stage-mac.sh    顺带出一个 zip（ditto 打的，保留符号链接与签名）
#
# 环境变量（都可选）：
#   BRIDGE_ELECTRON_ZIP      已下好的 electron-v<版本>-darwin-arm64.zip（内网 / 下不动时用），照样校验 SHA-256
#   BRIDGE_ELECTRON_MIRROR   Electron 发行包的镜像根，默认 https://github.com/electron/electron/releases/download
#                            （目录结构同官方：<根>/v<版本>/electron-v<版本>-darwin-arm64.zip）
#   BRIDGE_ELECTRON_SHA256   覆盖仓库里钉死的 SHA-256（只在自己确认过另一份包时用）
#   BRIDGE_NODE_PTY_TGZ      已下好的 node-pty-<版本>.tgz（npm 包），照样按 package-lock.json 里的 integrity 校验
#   BRIDGE_NPM_REGISTRY      npm 源，默认 https://registry.npmjs.org
#   BRIDGE_MAC_SIGN_IDENTITY 签名身份（make-signing-cert-mac.sh 建的证书名，或 Developer ID）；不设 = ad-hoc
#   BRIDGE_MAC_BUNDLE_ID     CFBundleIdentifier，默认 io.github.claude-bridge（与 Windows 的 AppUserModelId 同一个渠道身份）
#   BRIDGE_MAC_PRODUCT_NAME  产品名，默认 Bridge（决定 .app 名、菜单栏名、Helper 名）
#   BRIDGE_MAC_MIN_OS        LSMinimumSystemVersion，默认 15.0
#   BRIDGE_MAC_OUT           产物目录，默认 client/dist/mac
#   BRIDGE_MAC_CACHE         下载缓存，默认 client/build/.cache（已 gitignore）
#   BRIDGE_REPO              bridge 仓库根（读 src/ 与 package-lock.json），默认是 client/ 的上一级
#   BRIDGE_COMMIT            写进 version.json 的提交号；不在 git 检出里构建（比如 git archive 解出来的目录）时用它补上
#   BRIDGE_MAC_ZIP=1         同时出 zip

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLIENT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO="${BRIDGE_REPO:-$(cd "$CLIENT_ROOT/.." && pwd)}"
OUT_DIR="${BRIDGE_MAC_OUT:-$CLIENT_ROOT/dist/mac}"
CACHE_DIR="${BRIDGE_MAC_CACHE:-$SCRIPT_DIR/.cache}"
PRODUCT="${BRIDGE_MAC_PRODUCT_NAME:-Bridge}"
BUNDLE_ID="${BRIDGE_MAC_BUNDLE_ID:-io.github.claude-bridge}"
MIN_OS="${BRIDGE_MAC_MIN_OS:-15.0}"
SIGN_ID="${BRIDGE_MAC_SIGN_IDENTITY:--}"
ELECTRON_MIRROR="${BRIDGE_ELECTRON_MIRROR:-https://github.com/electron/electron/releases/download}"
NPM_REGISTRY="${BRIDGE_NPM_REGISTRY:-https://registry.npmjs.org}"
PLISTBUDDY=/usr/libexec/PlistBuddy

STAGE=""          # 半成品目录；成功后才换掉旧产物，失败时留着旧的
WORK=""           # 临时工作目录

say()  { printf '  %s\n' "$*"; }
step() { printf '\n[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
die()  { printf '\n错误：%s\n' "$*" >&2; exit 1; }

cleanup() {
  local code=$?
  [ -n "$WORK" ] && rm -rf "$WORK"
  if [ "$code" -ne 0 ]; then
    [ -n "$STAGE" ] && rm -rf "$STAGE"
    printf '\n构建没有完成（退出码 %s）。上一次的产物（如果有）没有动。\n' "$code" >&2
  fi
}
trap cleanup EXIT

case "${1:-}" in
  -h|--help) sed -n '2,32p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
esac

# ── 0. 环境与来源 ──────────────────────────────────────────────────────────
[ "$(uname -s)" = "Darwin" ] || die "这个脚本只能在 macOS 上跑（要用 ditto / codesign / iconutil 等系统工具）。"
[ "$(uname -m)" = "arm64" ] || say "注意：这台不是 Apple Silicon（$(uname -m)）。包是 arm64 的，在这台上跑不起来，只能构建。"

missing=""
for tool in curl unzip tar ditto plutil sips iconutil codesign xattr openssl shasum awk sed find file "$PLISTBUDDY"; do
  command -v "$tool" >/dev/null 2>&1 || [ -x "$tool" ] || missing="$missing $tool"
done
[ -z "$missing" ] || die "缺少系统工具：$missing"

[ -f "$REPO/src/config/versions.mjs" ] || die "在 $REPO 找不到 src/config/versions.mjs —— 用 BRIDGE_REPO 指到 bridge 仓库根。"
[ -f "$REPO/package-lock.json" ]       || die "在 $REPO 找不到 package-lock.json。"
for f in "$CLIENT_ROOT/desktop/main.cjs" "$CLIENT_ROOT/agent/config-store.cjs" "$CLIENT_ROOT/web-bridge/manifest.json" \
         "$SCRIPT_DIR/mac-device-runtime.txt" "$SCRIPT_DIR/assets/bridge-mac-icon-1024.png" "$SCRIPT_DIR/fetch-electron.ps1"; do
  [ -f "$f" ] || die "缺文件：$f（工作副本不完整？）"
done
case "$BUNDLE_ID" in *[!A-Za-z0-9.-]*|"") die "BRIDGE_MAC_BUNDLE_ID 只能含字母、数字、点和连字符：$BUNDLE_ID" ;; esac
case "$PRODUCT" in *[!A-Za-z0-9\ ]*|"") die "BRIDGE_MAC_PRODUCT_NAME 只能含字母、数字和空格：$PRODUCT" ;; esac

# ── 1. 版本 ────────────────────────────────────────────────────────────────
# Electron 版本只认 fetch-electron.ps1 里的 $Version（Windows 与 macOS 共用这一个来源，不在这里再写一份）
ELECTRON_VERSION="$(grep -E "^[[:space:]]*\[string\]\\\$Version[[:space:]]*=" "$SCRIPT_DIR/fetch-electron.ps1" | grep -oE "[0-9]+\.[0-9]+\.[0-9]+" | head -1 || true)"
[ -n "$ELECTRON_VERSION" ] || die "读不出 fetch-electron.ps1 里的 Electron 版本号。"
# 应用版本取自 versions.mjs（唯一来源）
APP_VERSION_CODE="$(grep -E "^export const APP_VERSION_CODE" "$REPO/src/config/versions.mjs" | grep -oE "[0-9]+" | head -1 || true)"
APP_VERSION_NAME="$(grep -E "^export const APP_VERSION_NAME" "$REPO/src/config/versions.mjs" | grep -oE "'[^']+'" | head -1 | tr -d "'" || true)"
[ -n "$APP_VERSION_CODE" ] && [ -n "$APP_VERSION_NAME" ] || die "读不出 src/config/versions.mjs 里的 APP_VERSION_CODE / APP_VERSION_NAME。"

# 构建号：和 Windows 一样是 yyyy.MM.dd.HHmm（客户端「检查更新」比的就是它），再加提交号
BUILD_DATE="$(date +%Y%m%d)"
BUILD_HM="$(date +%H%M)"
CLIENT_VERSION="$(date +%Y.%m.%d.%H%M)"
COMMIT="$(git -C "$REPO" rev-parse --short HEAD 2>/dev/null || true)"
[ -n "$COMMIT" ] || COMMIT="${BRIDGE_COMMIT:-}"
BUILD_ID="$CLIENT_VERSION"; [ -z "$COMMIT" ] || BUILD_ID="$CLIENT_VERSION+$COMMIT"
# CFBundleVersion 只认用点分开的整数：应用版本号 . 日期 . 时分（时分去掉前导零）
BUNDLE_VERSION="$APP_VERSION_CODE.$BUILD_DATE.$((10#$BUILD_HM))"

say "Electron v$ELECTRON_VERSION（darwin-arm64）、应用 $APP_VERSION_NAME（$APP_VERSION_CODE）、构建 $BUILD_ID"

mkdir -p "$CACHE_DIR"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/bridge-stage-mac.XXXXXX")"

sha256_of() { shasum -a 256 "$1" | awk '{print $1}'; }

# 下载：先到 .partial 再改名，断了不留半截文件
download() { # url dest
  say "下载 $1"
  local prog="-sS"; [ -t 2 ] && prog="--progress-bar"
  curl -fL --retry 3 --retry-delay 2 --connect-timeout 20 $prog -o "$2.partial" "$1" \
    || { rm -f "$2.partial"; return 1; }
  mv -f "$2.partial" "$2"
}

# ── 2. Electron ────────────────────────────────────────────────────────────
step "取得 Electron v$ELECTRON_VERSION"
EL_NAME="electron-v$ELECTRON_VERSION-darwin-arm64.zip"
EL_URL="$ELECTRON_MIRROR/v$ELECTRON_VERSION/$EL_NAME"

# 期望的 SHA-256：环境变量 > 仓库里钉死的（mac-electron.sha256） > 官方发行页同目录的 SHASUMS256.txt（只能防传输损坏，防不了镜像被换）
EL_SHA="${BRIDGE_ELECTRON_SHA256:-}"; EL_SHA_SRC="环境变量"
if [ -z "$EL_SHA" ] && [ -f "$SCRIPT_DIR/mac-electron.sha256" ]; then
  EL_SHA="$(tr -d '\r' < "$SCRIPT_DIR/mac-electron.sha256" | awk -v n="$EL_NAME" '$1 !~ /^#/ && ($2 == n || $2 == "*" n) {print $1; exit}')"
  EL_SHA_SRC="仓库里钉死的值（mac-electron.sha256）"
fi
if [ -z "$EL_SHA" ]; then
  say "仓库里没有钉 $EL_NAME 的校验值，改取发行页的 SHASUMS256.txt（升级 Electron 后请把它补进 mac-electron.sha256）"
  download "$ELECTRON_MIRROR/v$ELECTRON_VERSION/SHASUMS256.txt" "$WORK/SHASUMS256.txt" \
    || die "取不到 SHASUMS256.txt。可以用 BRIDGE_ELECTRON_SHA256 直接给校验值。"
  EL_SHA="$(tr -d '\r' < "$WORK/SHASUMS256.txt" | awk -v n="$EL_NAME" '{f=$2; sub(/^\*/, "", f); if (f == n) {print $1; exit}}')"
  EL_SHA_SRC="发行页的 SHASUMS256.txt"
fi
[ -n "$EL_SHA" ] || die "找不到 $EL_NAME 的 SHA-256。"

if [ -n "${BRIDGE_ELECTRON_ZIP:-}" ]; then
  EL_ZIP="$BRIDGE_ELECTRON_ZIP"
  [ -f "$EL_ZIP" ] || die "BRIDGE_ELECTRON_ZIP 指的文件不存在：$EL_ZIP"
  say "用指定的 Electron 包：$EL_ZIP"
else
  EL_ZIP="$CACHE_DIR/$EL_NAME"
  if [ -f "$EL_ZIP" ] && [ "$(sha256_of "$EL_ZIP")" != "$EL_SHA" ]; then
    say "缓存里的 $EL_NAME 校验不过，重新下载"; rm -f "$EL_ZIP"
  fi
  if [ -f "$EL_ZIP" ]; then say "复用缓存：$EL_ZIP"
  else download "$EL_URL" "$EL_ZIP" || die "下载 Electron 失败：$EL_URL
  网络不通或下得很慢时：在别的机器上下好这个文件，用 BRIDGE_ELECTRON_ZIP=<文件路径> 指给我；
  或用 BRIDGE_ELECTRON_MIRROR 换镜像（目录结构要和官方发行页一样）。"
  fi
fi
EL_GOT="$(sha256_of "$EL_ZIP")"
[ "$EL_GOT" = "$EL_SHA" ] || die "Electron 包的 SHA-256 对不上（$EL_ZIP）
  期望 $EL_SHA（来自$EL_SHA_SRC）
  实际 $EL_GOT
  文件损坏或被换过；删掉重下。确认要用这一份的话，设 BRIDGE_ELECTRON_SHA256 覆盖。"
say "SHA-256 通过（$EL_SHA_SRC）"

# ── 3. node-pty（不用 npm：直接下 npm 包的 tarball，按 package-lock.json 校验） ─
step "取得 node-pty"
lock_field() { # 键名；取 package-lock.json 里 node_modules/node-pty 那一段的字段
  awk -v key="\"$1\"" '
    /^[[:space:]]*"node_modules\/node-pty": *\{/ { inblock = 1; next }
    inblock && index($0, key) { s = $0; sub(/^[^:]*: *"/, "", s); sub(/".*$/, "", s); print s; exit }
    inblock && /^[[:space:]]*\}/ { exit }
  ' "$REPO/package-lock.json"
}
PTY_VERSION="$(lock_field version)"
PTY_INTEGRITY="$(lock_field integrity)"
[ -n "$PTY_VERSION" ] && [ -n "$PTY_INTEGRITY" ] || die "package-lock.json 里没有 node-pty 的 version / integrity。"
case "$PTY_INTEGRITY" in sha512-*) ;; *) die "node-pty 的 integrity 不是 sha512：$PTY_INTEGRITY" ;; esac

integrity_of() { echo "sha512-$(openssl dgst -sha512 -binary "$1" | openssl base64 -A)"; }

if [ -n "${BRIDGE_NODE_PTY_TGZ:-}" ]; then
  PTY_TGZ="$BRIDGE_NODE_PTY_TGZ"
  [ -f "$PTY_TGZ" ] || die "BRIDGE_NODE_PTY_TGZ 指的文件不存在：$PTY_TGZ"
  say "用指定的 node-pty 包：$PTY_TGZ"
else
  PTY_TGZ="$CACHE_DIR/node-pty-$PTY_VERSION.tgz"
  if [ -f "$PTY_TGZ" ] && [ "$(integrity_of "$PTY_TGZ")" != "$PTY_INTEGRITY" ]; then
    say "缓存里的 node-pty 校验不过，重新下载"; rm -f "$PTY_TGZ"
  fi
  if [ -f "$PTY_TGZ" ]; then say "复用缓存：$PTY_TGZ"
  else download "${NPM_REGISTRY%/}/node-pty/-/node-pty-$PTY_VERSION.tgz" "$PTY_TGZ" || die "下载 node-pty 失败。
  在别的机器上下好 ${NPM_REGISTRY%/}/node-pty/-/node-pty-$PTY_VERSION.tgz，用 BRIDGE_NODE_PTY_TGZ=<文件路径> 指给我；或用 BRIDGE_NPM_REGISTRY 换 npm 镜像。"
  fi
fi
PTY_GOT="$(integrity_of "$PTY_TGZ")"
[ "$PTY_GOT" = "$PTY_INTEGRITY" ] || die "node-pty 包的完整性校验对不上（$PTY_TGZ）
  期望 $PTY_INTEGRITY（package-lock.json）
  实际 $PTY_GOT
  版本要和根 package-lock.json 锁的一致（$PTY_VERSION）；删掉重下。"
say "node-pty $PTY_VERSION 完整性校验通过"
mkdir -p "$WORK/pty"
tar -xzf "$PTY_TGZ" -C "$WORK/pty" package/package.json package/LICENSE package/lib package/prebuilds/darwin-arm64 \
  || die "解 node-pty 包失败（里面没有 prebuilds/darwin-arm64？）"
[ -f "$WORK/pty/package/prebuilds/darwin-arm64/pty.node" ] && [ -f "$WORK/pty/package/prebuilds/darwin-arm64/spawn-helper" ] \
  || die "node-pty 包里缺 prebuilds/darwin-arm64 的 pty.node / spawn-helper。"

# ── 4. 解包并改名成 Bridge.app ─────────────────────────────────────────────
step "解包 Electron（ditto 保住符号链接与可执行位）并改名为 $PRODUCT.app"
STAGE="$OUT_DIR.partial"
rm -rf "$STAGE"
mkdir -p "$STAGE/.x"
ditto -x -k "$EL_ZIP" "$STAGE/.x" || die "解 Electron 包失败：$EL_ZIP"
[ -d "$STAGE/.x/Electron.app" ] || die "Electron 包里没有 Electron.app，包不对。"
APP="$STAGE/$PRODUCT.app"
mv "$STAGE/.x/Electron.app" "$APP"
RES="$APP/Contents/Resources"
# Electron 与 Chromium 的许可证随包带上（分发要保留版权声明）
[ -f "$STAGE/.x/LICENSE" ] && mv "$STAGE/.x/LICENSE" "$RES/LICENSE.electron"
[ -f "$STAGE/.x/LICENSES.chromium.html" ] && mv "$STAGE/.x/LICENSES.chromium.html" "$RES/LICENSES.chromium.html"
rm -rf "$STAGE/.x"

# 去掉 Electron 自带的默认应用（有 Resources/app 时它根本不会被用到，只是白占空间）与它的 asar 完整性登记
rm -f "$RES/default_app.asar"
# 换掉 Electron 的图标
rm -f "$RES/electron.icns"

# 主可执行文件改名。Electron 框架按主包的 CFBundleName 去 Frameworks 里找「<名> Helper*.app」：
# 只改主包不改 Helper，GPU / 渲染进程找不到 Helper，一启动就崩。所以 Helper 必须一起改（下面）。
mv "$APP/Contents/MacOS/Electron" "$APP/Contents/MacOS/$PRODUCT"

# ── 5. Info.plist ──────────────────────────────────────────────────────────
step "改写 Info.plist（主包与 Helper）"
pb_put() { # 文件 键 类型 值 —— 有就改，没有就加
  if ! "$PLISTBUDDY" -c "Set :$2 $4" "$1" 2>/dev/null; then "$PLISTBUDDY" -c "Add :$2 $3 $4" "$1"; fi
}
pb_del() { "$PLISTBUDDY" -c "Delete :$2" "$1" 2>/dev/null || true; }
pb_get() { "$PLISTBUDDY" -c "Print :$2" "$1" 2>/dev/null || true; }

PLIST="$APP/Contents/Info.plist"
pb_put "$PLIST" CFBundleName string "$PRODUCT"
pb_put "$PLIST" CFBundleDisplayName string "$PRODUCT"
pb_put "$PLIST" CFBundleExecutable string "$PRODUCT"
pb_put "$PLIST" CFBundleIdentifier string "$BUNDLE_ID"
pb_put "$PLIST" CFBundleIconFile string "bridge.icns"
pb_put "$PLIST" CFBundleShortVersionString string "$APP_VERSION_NAME"
pb_put "$PLIST" CFBundleVersion string "$BUNDLE_VERSION"
pb_put "$PLIST" LSMinimumSystemVersion string "$MIN_OS"
pb_put "$PLIST" LSApplicationCategoryType string "public.app-category.developer-tools"
pb_put "$PLIST" NSHighResolutionCapable bool true
# 这一期用得到的用途说明：网页里的语音输入用麦克风；连局域网里的服务端要「本地网络」授权（macOS 15 起弹窗时显示这句）。
# Electron 默认带的摄像头 / 蓝牙 / 系统音频采集说明这一期用不到，不申请；屏幕录制与辅助功能没有用途说明键，
# 等桌面操控立项时再加。
pb_put "$PLIST" NSMicrophoneUsageDescription string "Bridge 的语音输入需要使用麦克风。"
pb_put "$PLIST" NSLocalNetworkUsageDescription string "Bridge 要连接局域网里的 bridge 服务端。"
for key in NSCameraUsageDescription NSBluetoothAlwaysUsageDescription NSBluetoothPeripheralUsageDescription \
           NSAudioCaptureUsageDescription ElectronAsarIntegrity; do
  pb_del "$PLIST" "$key"
done
plutil -lint "$PLIST" >/dev/null || die "主包 Info.plist 改坏了。"

# Helper：目录名、MacOS 下的可执行文件名、CFBundleName / CFBundleExecutable / 标识符一起改
helper_count=0
for old in "$APP/Contents/Frameworks/"Electron\ Helper*.app; do
  [ -d "$old" ] || continue
  oldname="$(basename "$old" .app)"
  newname="${oldname/Electron/$PRODUCT}"
  new="$APP/Contents/Frameworks/$newname.app"
  mv "$old" "$new"
  mv "$new/Contents/MacOS/$oldname" "$new/Contents/MacOS/$newname"
  hp="$new/Contents/Info.plist"
  oldid="$(pb_get "$hp" CFBundleIdentifier)"
  pb_put "$hp" CFBundleName string "$newname"
  pb_put "$hp" CFBundleExecutable string "$newname"
  pb_put "$hp" CFBundleIdentifier string "${oldid/com.github.Electron/$BUNDLE_ID}"
  plutil -lint "$hp" >/dev/null || die "Helper 的 Info.plist 改坏了：$hp"
  helper_count=$((helper_count + 1))
done
[ "$helper_count" -ge 4 ] || die "只找到 $helper_count 个 Electron Helper（应有 4 个：主 / GPU / Renderer / Plugin），Electron 包结构变了？"
say "Helper 已改名：$helper_count 个"

# ── 6. 应用代码与设备运行时 ────────────────────────────────────────────────
step "放入应用代码（布局见 desktop/platform/layout.cjs）"
copy_tree() { # 源 目标 [tar 的排除项...]
  local src="$1" dst="$2"; shift 2
  local args=(--exclude '.DS_Store')
  local pat; for pat in "$@"; do args+=(--exclude "$pat"); done
  mkdir -p "$dst"
  (cd "$src" && tar -cf - "${args[@]}" .) | (cd "$dst" && tar -xf -)
}
copy_tree "$CLIENT_ROOT/desktop" "$RES/app" '*.test.cjs'
mkdir -p "$RES/agent"
cp "$CLIENT_ROOT/agent/config-store.cjs" "$RES/agent/config-store.cjs"
copy_tree "$CLIENT_ROOT/web-bridge" "$RES/web-bridge" '*.test.*'

# 设备运行时：清单由 build/mac-device-runtime.mjs 算好提交进仓库，这里照单拷贝（Mac 上没有 Node 算不了）
DR="$RES/device-runtime"
n=0
while IFS= read -r rel || [ -n "$rel" ]; do
  rel="${rel%$'\r'}"
  case "$rel" in ""|\#*) continue ;; esac
  [ -f "$REPO/src/$rel" ] || die "设备运行时清单里的 src/$rel 不存在。服务端源码变了而清单没更新？
  在开发机上执行 node client/build/mac-device-runtime.mjs 重新生成并提交。"
  mkdir -p "$DR/src/$(dirname "$rel")"
  cp "$REPO/src/$rel" "$DR/src/$rel"
  n=$((n + 1))
done < "$SCRIPT_DIR/mac-device-runtime.txt"
say "设备运行时：$n 个文件"

# node-pty：只要 package.json、lib（去测试与 sourcemap）、darwin-arm64 的预编译件
PTY_DST="$DR/node_modules/node-pty"
mkdir -p "$PTY_DST"
cp "$WORK/pty/package/package.json" "$WORK/pty/package/LICENSE" "$PTY_DST/"
copy_tree "$WORK/pty/package/lib" "$PTY_DST/lib" '*.test.js' '*.map'
copy_tree "$WORK/pty/package/prebuilds/darwin-arm64" "$PTY_DST/prebuilds/darwin-arm64"
chmod +x "$PTY_DST/prebuilds/darwin-arm64/spawn-helper"

# version.json：字段同 Windows 版（stage.ps1），再加标明布局的 appLayout；没有便携 Node，所以没有 nodeVersion
cat > "$RES/version.json" <<EOF
{
  "version": "$CLIENT_VERSION",
  "buildId": "$BUILD_ID",
  "builtAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "bridgeCommit": "$COMMIT",
  "shell": "electron-native",
  "electron": "$ELECTRON_VERSION",
  "productName": "$PRODUCT",
  "appUserModelId": "$BUNDLE_ID",
  "layout": "thin-client",
  "appLayout": "mac-app",
  "platform": "darwin-arm64",
  "appVersion": "$APP_VERSION_NAME",
  "appVersionCode": $APP_VERSION_CODE
}
EOF

# ── 7. 应用图标 ────────────────────────────────────────────────────────────
step "生成应用图标（sips + iconutil）"
ICONSET="$WORK/bridge.iconset"
mkdir -p "$ICONSET"
MASTER="$SCRIPT_DIR/assets/bridge-mac-icon-1024.png"
for spec in 16:icon_16x16 32:icon_16x16@2x 32:icon_32x32 64:icon_32x32@2x 128:icon_128x128 256:icon_128x128@2x \
            256:icon_256x256 512:icon_256x256@2x 512:icon_512x512 1024:icon_512x512@2x; do
  px="${spec%%:*}"; name="${spec#*:}"
  if [ "$px" = 1024 ]; then cp "$MASTER" "$ICONSET/$name.png"
  else sips -z "$px" "$px" "$MASTER" --out "$ICONSET/$name.png" >/dev/null || die "sips 缩放图标失败（$px）"
  fi
done
iconutil -c icns "$ICONSET" -o "$RES/bridge.icns" || die "iconutil 生成 .icns 失败。"

# ── 8. 自查：包里绝不能有服务端 / agent 运行时 ─────────────────────────────
step "核对包的内容"
bad=0
forbid() { # 描述 find 的参数...
  local desc="$1"; shift
  local hits; hits="$(find "$APP" "$@" 2>/dev/null | head -5)"
  if [ -n "$hits" ]; then printf '  不该有：%s\n%s\n' "$desc" "$(printf '%s\n' "$hits" | sed 's/^/    /')" >&2; bad=1; fi
}
forbid "服务端入口 / 启动脚本" \( -name server.mjs -o -name server-run.mjs -o -name server-setup.mjs -o -name cli.mjs -o -name app-server -o -name app-server.mjs \)
forbid "服务端目录（routes / agents / mcp / plugins / modules / harness / public）" -type d \( -name routes -o -name agents -o -name mcp -o -name plugins -o -name modules -o -name harness -o -name public \)
forbid "agent 运行时与二进制（Claude Code / Codex / agy / rg）" \( -iname claude -o -iname 'claude.exe' -o -iname codex -o -iname 'codex.exe' -o -iname agy -o -iname 'agy.exe' -o -iname rg -o -iname 'rg.exe' \) -type f
forbid "便携 Node" \( -name node -o -name node.exe \) -type f
forbid "sharp / @anthropic-ai / agent SDK" \( -name sharp -o -name '@anthropic-ai' -o -name '@img' -o -name 'claude-agent-sdk*' \)
forbid "Windows 桌面控制实现" -name remote-control-desktop.mjs
forbid "服务端构建信息" -name bridge-build.json
agent_files="$(cd "$RES/agent" && find . -type f | sort)"
[ "$agent_files" = "./config-store.cjs" ] || { printf '  agent/ 里应该只有 config-store.cjs，实际：\n%s\n' "$agent_files" >&2; bad=1; }
pkgs="$(cd "$DR/node_modules" && ls)"
[ "$pkgs" = "node-pty" ] || { printf '  device-runtime/node_modules 里应该只有 node-pty，实际：%s\n' "$pkgs" >&2; bad=1; }
have="$(cd "$DR/src" && find . -type f | sed 's#^\./##' | LC_ALL=C sort)"
want="$(tr -d '\r' < "$SCRIPT_DIR/mac-device-runtime.txt" | grep -v '^#' | grep -v '^$' | LC_ALL=C sort)"
[ "$have" = "$want" ] || { printf '  device-runtime/src 与清单不一致。\n' >&2; bad=1; }
[ -z "$(find "$APP" -name '*.test.cjs' -o -name '*.test.mjs' -o -name '*.test.js' | head -1)" ] || { printf '  包里还有测试文件。\n' >&2; bad=1; }
[ "$bad" -eq 0 ] || die "包的内容不合规（见上）。"
say "通过：没有服务端、agent 运行时、便携 Node、sharp、@anthropic-ai"

# ── 9. 签名（由内向外；不用已不推荐的 --deep 来签） ────────────────────────
step "签名（身份：$([ "$SIGN_ID" = "-" ] && echo "ad-hoc 临时签名" || echo "$SIGN_ID")）"
# 下载来的文件可能带隔离标记 / 资源 fork，codesign 遇到会拒签；先清掉
xattr -cr "$APP"
find "$APP" -name .DS_Store -delete

sign() {
  codesign --force --sign "$SIGN_ID" --timestamp=none "$@" || {
    printf '\n签名失败：%s\n' "$*" >&2
    [ "$SIGN_ID" = "-" ] || printf '  找不到身份「%s」？用 security find-identity -p codesigning 看钥匙串里有哪些；证书用 make-signing-cert-mac.sh 建。\n' "$SIGN_ID" >&2
    exit 1
  }
}
# 不开 hardened runtime（不带 --options runtime）：自用的临时 / 自签名包用不着它，也就不需要 JIT 等 entitlements；
# 将来要公证再加。
is_macho() { file -b "$1" 2>/dev/null | grep -q 'Mach-O'; }

# (1) 散放在包里的原生代码：node-pty 的 spawn-helper 与 pty.node，Framework 里的 dylib / crashpad / ShipIt
signed=0
while IFS= read -r -d '' f; do
  if is_macho "$f"; then sign "$f" >/dev/null 2>&1 || sign "$f"; signed=$((signed + 1)); fi
done < <(find "$DR/node_modules" "$APP/Contents/Frameworks" -type f \( -path '*/Libraries/*' -o -path '*/Helpers/*' -o -path '*/Resources/*' -o -path '*/prebuilds/*' \) -print0)
say "散放的原生代码：$signed 个"
# (2) Frameworks
for fw in "$APP/Contents/Frameworks/"*.framework; do sign "$fw" >/dev/null 2>&1 || sign "$fw"; done
say "Frameworks：已签"
# (3) Helper 应用
for h in "$APP/Contents/Frameworks/"*.app; do sign "$h" >/dev/null 2>&1 || sign "$h"; done
say "Helper：已签"
# (4) 主包（Resources 里的文件作为资源被封进签名，所以放在最后）
sign "$APP" >/dev/null 2>&1 || sign "$APP"
say "主包：已签"

# ── 10. 落位、校验、体积 ───────────────────────────────────────────────────
step "落位到 $OUT_DIR"
rm -rf "$OUT_DIR"
mv "$STAGE" "$OUT_DIR"
STAGE=""
APP="$OUT_DIR/$PRODUCT.app"

if [ "${BRIDGE_MAC_ZIP:-}" = 1 ]; then
  ZIP="$OUT_DIR/$PRODUCT-$APP_VERSION_NAME-$CLIENT_VERSION-mac-arm64.zip"
  rm -f "$ZIP"
  ditto -c -k --keepParent "$APP" "$ZIP" || die "打 zip 失败。"
  say "zip：$ZIP"
fi

step "校验签名"
plutil -lint "$APP/Contents/Info.plist"
# 校验可以用 --deep（它只是逐层检查嵌套代码，不是在签名）
codesign --verify --deep --strict --verbose=2 "$APP" || die "codesign 校验没过。"
echo "codesign --verify --deep --strict：通过"
codesign -dv "$APP" 2>&1 | grep -E '^(Identifier|Format|Signature|TeamIdentifier)=' | sed 's/^/  /' || true

step "完成：$APP"
du -sh "$APP" | awk '{print "  整包体积：" $1}'
for sub in Contents/Frameworks Contents/Resources/app Contents/Resources/device-runtime Contents/Resources/web-bridge; do
  du -sh "$APP/$sub" | awk -v s="$sub" '{print "    " s "：" $1}'
done
say "首次打开：自签名 / 临时签名的包会被 Gatekeeper 拦，见 client/README.md「macOS 客户端」。"
