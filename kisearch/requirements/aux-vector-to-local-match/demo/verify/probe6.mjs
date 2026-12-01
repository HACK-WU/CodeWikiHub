/**
 * R-01f —— 确认关键边界：缺 tags 字段的文档在 NOT CONTAIN_ANY 下被漏掉
 *
 * probe5 的 V1 暴露出：d5（无 tags 字段）在 `tags NOT CONTAIN_ANY ('aux')` 下**未被命中**，
 * 而 d4（空数组）被命中。这直接影响设计：
 *   - 若"普通文档不写 tags 字段"，则任何"排除某标签"的过滤都会漏掉这批文档
 *   - 若统一写空数组 tags: []，则正常
 *
 * 本轮验证：
 *   V1 复现差异（空数组 vs 缺字段）
 *   V2 空字符串数组 [''] 是否等价空数组
 *   V3 CONTAIN_ANY 是否同样漏掉缺字段文档（正向过滤）
 *   V4 显式写 null 的行为
 */

import { ZVecCreateAndOpen, ZVecCollectionSchema, ZVecDataType, ZVecIndexType } from '@zvec/zvec';
import fs from 'node:fs';
import path from 'node:path';

const DB = path.join(import.meta.dirname, 'db6');
fs.rmSync(DB, { recursive: true, force: true });
const results = [];
const rec = (id, name, ok, detail) => {
  results.push({ id, name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${id} ${name}`);
  if (detail !== undefined) console.log('   ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)));
};

const c = ZVecCreateAndOpen(DB, new ZVecCollectionSchema({
  name: 'demo',
  vectors: { name: 'embedding', dataType: ZVecDataType.VECTOR_FP32, dimension: 4 },
  fields: [
    { name: 'tags', dataType: ZVecDataType.ARRAY_STRING, nullable: true,
      indexParams: { indexType: ZVecIndexType.INVERT, enableRangeOptimization: false } },
  ],
}));

const stats = c.insertSync([
  { id: 'empty_arr', vectors: { embedding: [1, 0, 0, 0] }, fields: { tags: [] } },
  { id: 'no_field', vectors: { embedding: [0.9, 0.1, 0, 0] }, fields: {} },
  { id: 'empty_str', vectors: { embedding: [0.7, 0.3, 0, 0] }, fields: { tags: [''] } },
  { id: 'has_aux', vectors: { embedding: [0, 1, 0, 0] }, fields: { tags: ['aux'] } },
]);
rec('V0', '三类空值写入', stats.every((s) => s.ok), stats.filter((s) => !s.ok));

// 单独验证 null（预期被拒）
try {
  c.insertSync([{ id: 'null_val', vectors: { embedding: [0.8, 0.2, 0, 0] }, fields: { tags: null } }]);
  rec('V0-null', 'tags: null 写入', true, '意外通过');
} catch (err) {
  rec('V0-null', 'tags: null 写入（预期拒绝）', true, String(err?.message ?? err).slice(0, 100));
}

const scalar = (expr) => {
  try { return c.querySync({ topk: 100, filter: expr }).map((d) => d.id).sort(); }
  catch (err) { return { error: String(err?.message ?? err).slice(0, 110) }; }
};

// 读回形态
try {
  const docs = c.querySync({ topk: 100, outputFields: ['tags'] });
  const m = Object.fromEntries(docs.map((d) => [d.id, { v: d.fields?.tags, t: Array.isArray(d.fields?.tags) ? 'Array' : typeof d.fields?.tags }]));
  rec('V0b', '四类空值读回形态', true, m);
} catch (err) { rec('V0b', '读回', false, String(err?.message ?? err)); }

const all = ['empty_arr', 'empty_str', 'has_aux', 'no_field'];

// V1：NOT CONTAIN_ANY 下谁被漏掉
{
  const r = scalar(`tags NOT CONTAIN_ANY ('aux')`);
  const missed = Array.isArray(r) ? all.filter((id) => !r.includes(id)) : ['查询失败'];
  rec('V1', 'NOT CONTAIN_ANY 漏掉哪些', missed.length === 0, { 命中: r, 漏掉: missed });
}

// V2：正向 CONTAIN_ANY 下谁被漏掉（预期只命中 has_aux）
{
  const r = scalar(`tags CONTAIN_ANY ('aux')`);
  rec('V2', 'CONTAIN_ANY 正向', JSON.stringify(r) === JSON.stringify(['has_aux']), r);
}

// V3：纯 scope 式过滤（不带数组条件）能否拿到全部
{
  const r = scalar(`tags != ''`);   // 会走 contain_* 分支，预期报错
  rec('V3', `tags != ''（会走 contain 分支）`, true, r);
}

// V4：结论性验证 —— 统一写空数组后是否所有行都可被 NOT 命中
{
  const r = scalar(`tags NOT CONTAIN_ANY ('aux')`);
  const ok = Array.isArray(r) && r.length === 4 && !r.includes('has_aux');
  rec('V4', '结论：NOT 只覆盖"写了空数组"的行',
    ok, { 命中数: Array.isArray(r) ? r.length : r, 命中: r, 说明: 'no_field / null_val 均在 NOT 下不可见' });
}

console.log('\n──────── 汇总 ────────');
console.log(`通过 ${results.filter((r) => r.ok).length} / ${results.length}`);
try { c.closeSync?.(); } catch {}
fs.rmSync(DB, { recursive: true, force: true });