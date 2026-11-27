import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHubCatalog } from './catalog.mjs';

const official = new Map([
  ['gpt-6-luna', { slug: 'gpt-6-luna', display_name: 'GPT-6-Luna', visibility: 'list', context_window: 272000, default_reasoning_level: 'medium',
    supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }], service_tiers: [{ id: 'priority' }], additional_speed_tiers: ['fast'], shell_type: 'unified_exec' }],
  ['gpt-6.2-sol', { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list', context_window: 500000, default_reasoning_level: 'medium',
    supported_reasoning_levels: [{ effort: 'medium' }], service_tiers: [], shell_type: 'unified_exec', marker: 'sol' }],
]);

test('按「<服务>/<模型>」登记：同型号抄官方条目，其余拿 GPT 条目当模板并填上上下文与强度', () => {
  const data = buildHubCatalog([
    { tag: 'h1', models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' }, { id: 'deepseek-chat', label: 'DeepSeek Chat', contextWindow: 128000, efforts: ['high', 'low'] }] },
  ], official);
  const [sol, ds] = data.models;
  assert.equal(sol.slug, 'h1/gpt-6.2-sol');
  assert.equal(sol.marker, 'sol');
  assert.equal(sol.context_window, 500000);
  assert.equal(ds.slug, 'h1/deepseek-chat');
  assert.equal(ds.display_name, 'DeepSeek Chat');
  assert.equal(ds.context_window, 128000);
  assert.deepEqual(ds.supported_reasoning_levels.map((x) => x.effort), ['high', 'low']);
  assert.equal(ds.default_reasoning_level, 'high');
  // 这条通道不收 Fast
  assert.deepEqual([ds.service_tiers, ds.additional_speed_tiers], [[], []]);
  // 没改到官方表本身
  assert.equal(official.get('gpt-6-luna').slug, 'gpt-6-luna');
});

test('这台机器上一条官方条目都没有：不写资料表', () => {
  assert.equal(buildHubCatalog([{ tag: 'h1', models: [{ id: 'x' }] }], new Map()), null);
});
