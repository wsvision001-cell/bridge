#!/bin/bash
# 在登录钥匙串里建一张固定的自签名「代码签名」证书，给 stage-mac.sh 签 Bridge.app 用。
#
# !! 这个脚本会改你的登录钥匙串（导入一张证书和它的私钥），并可能弹出系统的授权对话框。
# !! 请你自己在 Mac 的「终端」里手动运行；构建脚本、自动化流程都不会、也不应该替你运行它。
#
# 为什么要有它：
#   临时签名（ad-hoc）每次构建的代码身份都不同，macOS 把它当成「另一个 App」——
#   「本地网络」「麦克风」等授权、钥匙串里的条目每次升级都要重新来过。
#   用同一张证书签，代码身份稳定，升级覆盖安装后这些授权还在。
#   它仍然是自签名：没有 Apple 的信任链，也不能公证，别的机器上第一次打开照样要手动放行（见 client/README.md）。
#
# 用法：
#   bash client/build/make-signing-cert-mac.sh [证书名]      默认「Bridge Local Signing」
#   然后：BRIDGE_MAC_SIGN_IDENTITY="Bridge Local Signing" bash client/build/stage-mac.sh
#
# 只做一件事：证书已存在就什么都不改；不存在才新建。证书有效期 10 年，私钥只放在登录钥匙串里，不落盘。

set -euo pipefail

NAME="${1:-Bridge Local Signing}"
# 一定用系统自带的 openssl（LibreSSL）：PATH 里排在前面的 Homebrew OpenSSL 3 导出的 p12 用了新的加密算法，系统的 security import 不认
OPENSSL=/usr/bin/openssl
KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"
[ -f "$KEYCHAIN" ] || KEYCHAIN="$HOME/Library/Keychains/login.keychain"

die() { printf '\n错误：%s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || die "只能在 macOS 上运行。"
[ -x "$OPENSSL" ] || die "缺少系统工具：$OPENSSL"
command -v security >/dev/null 2>&1 || die "缺少系统工具：security"
[ -f "$KEYCHAIN" ] || die "找不到登录钥匙串：$KEYCHAIN"

if security find-certificate -c "$NAME" "$KEYCHAIN" >/dev/null 2>&1; then
  echo "钥匙串里已经有「${NAME}」，什么都没改。"
  echo "签名时用：BRIDGE_MAC_SIGN_IDENTITY=\"$NAME\" bash client/build/stage-mac.sh"
  exit 0
fi

cat <<EOF

这个脚本将：
  1. 生成一张名为「${NAME}」的自签名代码签名证书（RSA 2048，有效期 10 年）；
  2. 把它和私钥导入你的登录钥匙串：
     $KEYCHAIN
  3. 允许 codesign 使用这把私钥（不用每次签名都输密码）。
可能会弹出系统对话框，要你输入登录密码。它不需要 sudo，也不会改系统的信任设置。
EOF
printf '继续吗？输入 y 回车确认，其他任意键取消：'
read -r answer
[ "$answer" = "y" ] || { echo "已取消，什么都没改。"; exit 1; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/bridge-cert.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

cat > "$WORK/openssl.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $NAME
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
EOF

"$OPENSSL" req -x509 -newkey rsa:2048 -nodes -days 3650 -config "$WORK/openssl.cnf" \
  -keyout "$WORK/key.pem" -out "$WORK/cert.pem" 2>/dev/null || die "生成证书失败。"

# 一次性的临时口令只用于这个 p12 中转文件，导入后文件就删
P12PASS="$("$OPENSSL" rand -hex 12)"
# 系统 LibreSSL 的默认 p12 加密算法是系统 security 认的那种，所以不指定算法、用默认
"$OPENSSL" pkcs12 -export -inkey "$WORK/key.pem" -in "$WORK/cert.pem" -name "$NAME" \
  -out "$WORK/id.p12" -passout "pass:$P12PASS" || die "打包 p12 失败。"

security import "$WORK/id.p12" -k "$KEYCHAIN" -P "$P12PASS" -T /usr/bin/codesign \
  || die "导入钥匙串失败。"

echo
echo "完成。用 security find-identity -p codesigning 可以看到「${NAME}」"
echo "（自签名证书会显示 CSSMERR_TP_NOT_TRUSTED，这是正常的：codesign 照样能用它签名）。"
echo "签名时用：BRIDGE_MAC_SIGN_IDENTITY=\"$NAME\" bash client/build/stage-mac.sh"
echo "第一次签名时系统若问「codesign 想使用钥匙串里的密钥」，选「始终允许」。"
