/**
 * R-01d —— NOT 语法收尾 + 组合场景
 *
 * 前三轮已知：CONTAIN_ANY / CONTAIN_ALL 可用，但 NOT 前缀报错。
 * 本轮试其它否定写法，并验证项目真实需要的一个组合：
 *   "按 scope 过滤 + 按标签过滤 + 向量检索" 同时生效
 */

import { ZVecCreateAndOpen, ZVecCollectionSchema, ZVecDataType, ZVecIndexType } from '@zvec/zvec';
import fs from 'node:fs';
import path from 'node:path';

const DB = path.join(import.meta.dirname, 'db4');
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
    { name: 'scope', dataType: ZVecDataType.STRING, nullable: true,
      indexParams: { indexType: ZVecIndexType.INVERT, enableRangeOptimization: false } },
  ],
}));

c.insertSync([
  { id: 'd1', vectors: { embedding: [1, 0, 0, 0] }, fields: { tags: ['api', 'decision'], scope: 's1' } },
  { id: 'd2', vectors: { embedding: [0.9, 0.1, 0, 0] }, fields: { tags: ['api'], scope: 's1' } },
  { id: 'd3', vectors: { embedding: [0, 1, 0, 0] }, fields: { tags: ['采集下发'], scope: 's2' } },
  { id: 'd4', vectors: { embedding: [0, 0, 1, 0] }, fields: { tags: [], scope: 's1' } },
  { id: 'd5', vectors: { embedding: [0, 0, 0, 1] }, fields: { scope: 's1' } },
]);

const scalar = (expr) => {
  try {
    return c.querySync({ topk: 100, filter: expr }).map((d) => d.id).sort();
  } catch (err) {
    return { error: String(err?.message ?? err).slice(0, 120) };
  }
};

// NOT 的各种写法
for (const [label, expr] of [
  ['!= 空串', `tags != ''`],
  ['NOT() 函数式', `NOT(tags CONTAIN_ANY ('api'))`],
  ['布尔取反 !', `!(tags CONTAIN_ANY ('api'))`],
  ['NOT CONTAIN_ANY 无括号参数', `tags NOT CONTAIN_ANY ('api')`],
]) {
  const r = scalar(expr);
  rec(`V1-${label}`, expr, !r?.error, r);
}

// 核心组合：scope + 标签（这正是项目里 buildScopeTagFilter 要产出形态）
{
  const expr = `scope = 's1' AND tags CONTAIN_ANY ('api')`;
  const ids = scalar(expr);
  rec('V2', 'scope + 标签 组合过滤', JSON.stringify(ids) === JSON.stringify(['d1', 'd2']), { expr, ids });
}
{
  const expr = `(scope = 's1' OR scope = 's2') AND tags CONTAIN_ANY ('api','采集下发')`;
  const ids = scalar(expr);
  rec('V3', '多 scope OR + 多标签 OR', JSON.stringify(ids) === JSON.stringify(['d1', 'd2', 'd3']), { expr, ids });
}
// 数组元素数量上限（原生库提到 "no more than N"）
{
  const many = Array.from({ length: 64 }, (_, i) => `t${i}`);
  const expr = `tags CONTAIN_ANY (${many.map((t) => `'${t}'`).join(',')})`;
  const ids = scalar(expr);
  rec('V4', 'CONTAIN_ANY 64 个值', !ids?.error, ids?.error ? ids : { 命中: ids });
}

console.log('\n──────── 汇总 ────────');
console.log(`通过 ${results.filter((r) => r.ok).length} / ${results.length}`);
try { c.closeSync?.(); } catch {}
fs.rmSync(DB, { recursive: true, force: true });