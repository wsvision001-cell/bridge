// Mac 包的版本号：从文件名或同名 .json 里取，比较口径与桌面客户端（client/desktop/main.cjs 的 compareVersions）一致——
// 按 . 和 - 切段、逐段按数字比，缺的段当 0。Mac 包的版本号就是包里 version.json 的 version（如 2026.11.25.1430），
// 客户端拿自己 version.json 里的那个值来比，两边同一口径才不会出现「装了新版还提示更新」。

export function compareVersions(a, b) {
  const x = String(a || '').split(/[.-]/).map((n) => Number(n) || 0);
  const y = String(b || '').split(/[.-]/).map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d;
  }
  return 0;
}

// 版本号只收数字开头、字母数字与 . + - 组成、≤40 字的写法：会原样回给客户端，也会拼进日志
export const VERSION_RE = /^[0-9][0-9A-Za-z.+-]{0,39}$/;
export const validVersion = (v) => typeof v === 'string' && VERSION_RE.test(v);

/** 从包文件名里认出版本号：取第一个「数字.数字…」——Bridge-2026.11.25.1430-mac-arm64.zip → 2026.11.25.1430。认不出回 ''。 */
export function versionFromName(name) {
  const m = /(?:^|[^0-9.])(\d+(?:\.\d+)+)/.exec(String(name || ''));
  return m && validVersion(m[1]) ? m[1] : '';
}

/** latest 比 current 新吗？current 为空（客户端没报）一律算新。 */
export function isNewer(latest, current) {
  if (!latest) return false;
  if (!current) return true;
  return compareVersions(latest, current) > 0;
}
