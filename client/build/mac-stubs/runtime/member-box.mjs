// macOS 瘦客户端构建期桩：member-box 仅用于 Linux 多用户服务端沙箱，在 macOS 上恒为未启用。
// 打包时用此零依赖桩替换真实的 src/runtime/member-box.mjs，避免将服务端 claude-cli 或第三方依赖 undici 拉入 Mac 瘦客户端。
export const boxed = () => '';
export const readyBox = async () => null;
export const inboundPort = () => 0;
export const memberSpawn = () => { throw new Error('member-box is unavailable in macOS thin client'); };
export const releaseInbound = () => {};
