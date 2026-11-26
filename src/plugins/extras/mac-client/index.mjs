// Mac 客户端适配插件：服务端路径 ↔ Mac 挂载路径的对照与换算、macOS 设备的 agent 提示、Mac 客户端包的版本与下载。
// 实现都在 lib/ 下，这里只做编排。

import { setup } from './lib/setup.mjs';

export function apply(ctx, config) {
  // 用到的公共能力：查设备（ops.call）、给各 agent 的工具（tools.agents）、每轮参数（claude.options）
  for (const cap of ['ops.call', 'tools.agents', 'claude.options']) {
    if (!ctx.has(cap)) throw new Error(`这台 bridge 太旧，缺插件能力 ${cap}，请先升级服务端`);
  }
  setup(ctx, config);
}
