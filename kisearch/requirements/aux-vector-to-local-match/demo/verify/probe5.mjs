/**
 * R-01e —— 补齐 32 上限的分批策略 + NOT CONTAIN_ANY 语义确认
 *
 * 已知限制：CONTAIN_ANY 列表最多 32 个值（原生报错 "only support list size no more than 32"）。
 * 项目真实场景：monitor-memory 有 226 个 tag，如果要"排除所有辅助 tag"必须分批。
 *
 * 本轮验证：
 *   V1 NOT CONTAIN_ANY 的语义是否等价"不含任一值"（含空数组/缺字段文档）
 *   V2 32+ 个值时分批 OR 是否可用（模拟 buildScopeTagFilter 的降级写法）
 *   V3 一次 32 个值的边界是否包含（32 恰好可用）
 */

import { ZVecCreateAndOpen, ZVecCollectionSchema, ZVecDataType, ZVecIndexType } from '@zvec/zvec';
import fs from 'node:fs';
import path from 'node:path';

const DB = path.join(import.meta.dirname, 'db5');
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

c.insertSync([
  { id: 'd1', vectors: { embedding: [1, 0, 0, 0] }, fields: { tags: ['api'] } },
  { id: 'd2', vectors: { embedding: [0.9, 0.1, 0, 0] }, fields: { tags: ['api', 'aux'] } },
  { id: 'd3', vectors: { embedding: [0, 1, 0, 0] }, fields: { tags: ['aux'] } },
  { id: 'd4', vectors: { embedding: [0, 0, 1, 0] }, fields: { tags: [] } },
  { id: 'd5', vectors: { embedding: [0, 0, 0, 1] }, fields: {} },  // 缺字段
  { id: 'd6', vectors: { embedding: [0.5, 0.5, 0, 0] }, fields: { tags: ['other'] } },
]);

const scalar = (expr) => {
  try { return c.querySync({ topk: 100, filter: expr }).map((d) => d.id).sort(); }
  catch (err) { return { error: String(err?.message ?? err).slice(0, 110) }; }
};

// V1：NOT CONTAIN_ANY 语义 = 不含任一值（含 d4 空数组 / d5 缺字段）
{
  const r = scalar(`tags NOT CONTAIN_ANY ('aux')`);
  rec('V1', `NOT CONTAIN_ANY('aux') 语义`, JSON.stringify(r) === JSON.stringify(['d1', 'd4', 'd5', 'd6']),
    { ids: r, 期望: ['d1', 'd4', 'd5', 'd6'], 说明: 'd4 空数组、d5 缺字段 都应命中' });
}

// V2：32 个值上限 —— 恰好 32
{
  const t32 = Array.from({ length: 32 }, (_, i) => `t${i}`);
  const r = scalar(`tags CONTAIN_ANY (${t32.map((t) => `'${t}'`).join(',')})`);
  rec('V2', '恰好 32 个值', !r?.error, r?.error ?? { 命中: r });
}

// V3：33 个值 —— 预期失败，确认边界
{
  const t33 = Array.from({ length: 33 }, (_, i) => `t${i}`);
  const r = scalar(`tags CONTAIN_ANY (${t33.map((t) => `'${t}'`).join(',')})`);
  rec('V3', '33 个值应报错（边界确认）', !!r?.error, r?.error ?? { 意外通过: r });
}

// V4：分批 OR 模拟（40 个值 → 2 批 × 20）
{
  const t40 = Array.from({ length: 40 }, (_, i) => `t${i}`);
  const chunks = [];
  for (let i = 0; i < t40.length; i += 20) chunks.push(t40.slice(i, i + 20));
  const expr = chunks.map((ck) => `tags CONTAIN_ANY (${ck.map((t) => `'${t}'`).join(',')})`).join(' OR ');
  const r = scalar(expr);
  rec('V4', '40 个值分批 OR（2×20）', !r?.error, r?.error ?? { 命中: r, 表达式长度: expr.length });
}

// V5：多值 OR 的分批 NOT（排除 40 个辅助 tag 的场景）
{
  const t40 = Array.from({ length: 40 }, (_, i) => `t${i}`);
  const chunks = [];
  for (let i = 0; i < t40.length; i += 20) chunks.push(t40.slice(i, i + 20));
  const expr = chunks.map((ck) => `tags NOT CONTAIN_ANY (${ck.map((t) => `'${t}'`).join(',')})`).join(' AND ');
  const r = scalar(expr);
  rec('V5', '40 个值分批 NOT（排除场景）', !r?.error, r?.error ?? { 命中: r });
}

console.log('\n──────── 汇总 ────────');
console.log(`通过 ${results.filter((r) => r.ok).length} / ${results.length}`);
try { c.closeSync?.(); } catch {}
fs.rmSync(DB, { recursive: true, force: true });