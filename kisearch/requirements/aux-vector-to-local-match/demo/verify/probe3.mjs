/**
 * R-01c —— 补齐三个未结论项
 *
 *  V1 NOT 的正确写法（前一轮 `NOT (tags CONTAIN_ANY (...))` 语法报错）
 *  V2 纯标量过滤（项目 handleListIds 就是 querySync 不带 fieldName），验证数组过滤可用
 *  V3 旧数据（无 tags 字段 / 空数组）在 CONTAIN_ANY 与 NOT 下的行为
 *  V4 deleteByFilter 按数组删
 *  V5 数组字段写空数组 vs 不写字段，读回差异
 */

import { ZVecCreateAndOpen, ZVecCollectionSchema, ZVecDataType, ZVecIndexType } from '@zvec/zvec';
import fs from 'node:fs';
import path from 'node:path';

const DB = path.join(import.meta.dirname, 'db3');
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
  { id: 'd3', vectors: { embedding: [0, 1, 0, 0] }, fields: { tags: ['采集下发'], scope: 's1' } },
  { id: 'd4', vectors: { embedding: [0, 0, 1, 0] }, fields: { tags: [], scope: 's1' } },
  { id: 'd5', vectors: { embedding: [0, 0, 0, 1] }, fields: { scope: 's1' } },
]);

// V1：NOT 的几种写法
for (const [label, expr] of [
  ['单条 NOT', `NOT tags CONTAIN_ANY ('api')`],
  ['双 NOT', `NOT (tags CONTAIN_ANY ('api'))`],
  ['NOT CONTAIN_ALL', `NOT tags CONTAIN_ALL ('api')`],
]) {
  try {
    const ids = c.querySync({ fieldName: 'embedding', vector: [1, 0, 0, 0], topk: 10, filter: expr }).map((h) => h.id).sort();
    rec(`V1-${label}`, expr, true, ids);
  } catch (err) {
    rec(`V1-${label}`, expr, false, String(err?.message ?? err).slice(0, 120));
  }
}

// V2：纯标量过滤（handleListIds 的形态）
try {
  const ids = c.querySync({ topk: 100, filter: `tags CONTAIN_ANY ('api')` }).map((d) => d.id).sort();
  rec('V2', '纯标量过滤(无 fieldName)', JSON.stringify(ids) === JSON.stringify(['d1', 'd2']), ids);
} catch (err) {
  rec('V2', '纯标量过滤(无 fieldName)', false, String(err?.message ?? err).slice(0, 140));
}

// V3：空数组 / 缺字段在 CONTAIN_ANY 下是否被排除
try {
  const ids = c.querySync({ topk: 100, filter: `tags CONTAIN_ANY ('api','decision','采集下发')` }).map((d) => d.id).sort();
  rec('V3', 'CONTAIN_ANY 自动排除空数组/缺字段',
    !ids.includes('d4') && !ids.includes('d5'), { ids, 应排除: ['d4', 'd5'] });
} catch (err) {
  rec('V3', 'CONTAIN_ANY 排除空值', false, String(err?.message ?? err).slice(0, 140));
}

// V4：deleteByFilter
try {
  const s = c.deleteByFilterSync(`tags CONTAIN_ANY ('采集下发')`);
  const left = c.querySync({ topk: 100, filter: `scope = 's1'` }).map((d) => d.id).sort();
  rec('V4', 'deleteByFilter 按数组删', !!s?.ok && !left.includes('d3'), { status: s?.code, 剩余: left });
} catch (err) {
  rec('V4', 'deleteByFilter 按数组删', false, String(err?.message ?? err).slice(0, 140));
}

// V5：空数组 vs 缺字段读回差异
try {
  const docs = c.querySync({ topk: 100, filter: `scope = 's1'`, outputFields: ['tags'] });
  const m = Object.fromEntries(docs.map((d) => [d.id, d.fields?.tags]));
  rec('V5', '空数组 vs 缺字段读回形态', true, {
    d4_空数组: m.d4, d4_type: Array.isArray(m.d4) ? 'Array' : typeof m.d4,
    d5_缺字段: m.d5, d5_type: Array.isArray(m.d5) ? 'Array' : typeof m.d5,
  });
} catch (err) {
  rec('V5', '读回形态', false, String(err?.message ?? err).slice(0, 140));
}

console.log('\n──────── 汇总 ────────');
console.log(`通过 ${results.filter((r) => r.ok).length} / ${results.length}`);
try { c.closeSync?.(); } catch {}
fs.rmSync(DB, { recursive: true, force: true });