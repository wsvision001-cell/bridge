// 凭据不能出现在进程命令行参数里：处理凭据的这几个文件根本不起子进程（加密存储走核心的 readSecrets / writeSecrets，
// DPAPI 那一步由核心经 stdin 传数据密钥），所以不存在「密码被拼进 argv」的路径。这条测试守住这一点。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CRED_FILES = ['nas-cred.mjs', 'mac-channel.mjs', 'pair-app.mjs', 'planner.mjs', 'member-status.mjs', 'mount-plan.mjs', 'mac-report.mjs', 'core-info.mjs'];

test('处理凭据的文件里没有任何子进程调用', () => {
  for (const f of CRED_FILES) {
    const src = readFileSync(path.join(HERE, f), 'utf8');
    assert.doesNotMatch(src, /child_process|execFile|execSync|spawn\(|spawnSync/, f);
  }
});

test('日志调用里不带密码字段：ctx.log / warn / throw 的参数里没有 password 变量', () => {
  for (const f of ['nas-cred.mjs', 'mac-channel.mjs', 'pair-app.mjs']) {
    const src = readFileSync(path.join(HERE, f), 'utf8');
    for (const m of src.matchAll(/(?:ctx\.(?:log|warn)|ctx\.warn\?\.|throw new Error)\(([^;\n]*)\)/g)) {
      assert.doesNotMatch(m[1], /password|secret(?!s)|\bpw\b/i, f + ': ' + m[0].slice(0, 80));
    }
  }
});
