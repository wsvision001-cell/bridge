// 模型中心那个 Codex 进程的模型资料表（config 的 model_catalog_json）。
// 模型中心的模型在 Codex 里叫「<服务>/<模型>」，Codex 自带的资料里查不到这个名字，就退回一份通用资料并报
// 「Model metadata for … not found」：上下文上限、自动压缩时机、推理档都可能不对。这里按名字登记每个模型：
// 内容优先抄同型号的官方条目（各号 home 里 Codex 拉下来的 models_cache.json），抄不到就拿一条 GPT 条目当模板，
// 再填上模型中心报的上下文与强度档。资料表会整个替换掉这个进程的模型列表——hub 进程本来就只跑模型中心的模型。

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { homesRoot } from '../pool/homes.mjs';

const EFFORT_DESC = {
  none: 'No reasoning', minimal: 'Minimal reasoning', low: 'Fast responses with lighter reasoning',
  medium: 'Balances speed and reasoning depth', high: 'Greater reasoning depth for complex problems',
  xhigh: 'Extra high reasoning depth', max: 'Maximum reasoning depth', ultra: 'Ultra reasoning depth',
};

/** 本机能找到的官方模型条目（slug -> 条目）：各号 home 与 ~/.codex 的 models_cache.json。 */
export function officialModels(dirs = cacheDirs()) {
  const out = new Map();
  for (const dir of dirs) {
    try {
      const d = JSON.parse(readFileSync(path.join(dir, 'models_cache.json'), 'utf8'));
      for (const m of Array.isArray(d?.models) ? d.models : []) if (m?.slug && !out.has(m.slug)) out.set(m.slug, m);
    } catch {}
  }
  return out;
}

function cacheDirs() {
  const dirs = [process.env.CODEX_HOME || path.join(os.homedir(), '.codex')];
  try { for (const e of readdirSync(homesRoot(), { withFileTypes: true })) if (e.isDirectory()) dirs.push(path.join(homesRoot(), e.name)); } catch {}
  return dirs.filter((d) => existsSync(d));
}

const norm = (s) => String(s || '').toLowerCase().replace(/[\s_.]+/g, '-');

/** 给模型挑模板：同名的官方条目 > 去掉前缀 / 日期后同名 > 列表里第一条能对外用的 GPT 条目。 */
function templateFor(model, official) {
  const want = norm(model);
  for (const [slug, m] of official) if (norm(slug) === want) return m;
  for (const [slug, m] of official) if (want.endsWith(norm(slug)) || want.startsWith(norm(slug) + '-')) return m;
  const list = [...official.values()];
  return list.find((m) => /^gpt-/.test(m.slug) && m.visibility !== 'hide') || list.find((m) => /^gpt-/.test(m.slug)) || list[0] || null;
}

/**
 * 资料表 { models:[…] }。services 的形状同 modelServices('codex')：[{ tag, models:[{ id, label, contextWindow?, efforts? }], defaultModel }]。
 * 一条模板都找不到（这台机器从没跑过 Codex）返回 null：不写资料表，照旧用 Codex 的通用资料。
 */
export function buildHubCatalog(services, official = officialModels()) {
  if (!official.size) return null;
  const models = [];
  let priority = 0;
  for (const s of services) {
    for (const m of s.models || []) {
      const base = templateFor(m.id, official);
      if (!base) continue;
      const e = JSON.parse(JSON.stringify(base));
      e.slug = `${s.tag}/${m.id}`;
      e.display_name = m.label || m.id;
      e.visibility = 'list';
      e.priority = priority++;
      e.upgrade = null;
      // 这条通道不收 service_tier（Fast）：别让 Codex 以为能开
      e.service_tiers = [];
      e.additional_speed_tiers = [];
      if (Number.isFinite(m.contextWindow) && m.contextWindow > 0) e.context_window = m.contextWindow;
      const efforts = (Array.isArray(m.efforts) ? m.efforts : []).map((x) => (typeof x === 'string' ? x : x?.id || x?.value)).filter(Boolean);
      if (efforts.length) {
        e.supported_reasoning_levels = efforts.map((effort) => ({ effort, description: EFFORT_DESC[effort] || effort }));
        if (!efforts.includes(e.default_reasoning_level)) e.default_reasoning_level = efforts.includes('medium') ? 'medium' : efforts[0];
      }
      models.push(e);
    }
  }
  return models.length ? { models } : null;
}
