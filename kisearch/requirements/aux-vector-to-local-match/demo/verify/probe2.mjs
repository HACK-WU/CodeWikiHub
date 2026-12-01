/**
 * R-01b —— 用原生库字符串里发现的 CONTAIN_ANY / CONTAIN_ALL 语法复测
 *
 * 前一轮 probe.mjs 的报错信息泄露了操作符名：
 *   "Contain_* rel expr only works with array data type and array data type only
 *    works with contain_* op."
 * 从 .node 二进制里 grep 到 CONTAIN_ALL / CONTAIN_ANY。
 *
 * 本轮验证：
 *   V4 包含式过滤的正确语法
 *   V5 中文标签值
 *   V6 listIds / deleteByFilter 是否同样支持
 *   V7 与 group/scope 等其它条件 and 组合
 */

import { ZVecCreateAndOpen, ZVecCollectionSchema, ZVecDataType, ZVecIndexType } from '@zvec/zvec';
import fs from 'node:fs';
import path from 'node:path';

const DB = path.join(import.meta.dirname, 'db2');
fs.rmSync(DB, { recursive: true, force: true });

const results = [];
function rec(id, name, ok, detail) {
  results.push({ id, name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${id} ${name}`);
  if (detail !== undefined) console.log('   ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)));
}

const schema = new ZVecCollectionSchema({
  name: 'demo',
  vectors: { name: 'embedding', dataType: ZVecDataType.VECTOR_FP32, dimension: 4 },
  fields: [
    { name: 'tags', dataType: ZVecDataType.ARRAY_STRING, nullable: true,
      indexParams: { indexType: ZVecIndexType.INVERT, enableRangeOptimization: false } },
    { name: 'scope', dataType: ZVecDataType.STRING, nullable: true,
      indexParams: { indexType: ZVecIndexType.INVERT, enableRangeOptimization: false } },
  ],
});
const c = ZVecCreateAndOpen(DB, schema);

const docs = [
  { id: 'd1', vectors: { embedding: [1, 0, 0, 0] }, fields: { tags: ['api', 'decision'], scope: 's1' } },
  { id: 'd2', vectors: { embedding: [0.9, 0.1, 0, 0] }, fields: { tags: ['api'], scope: 's1' } },
  { id: 'd3', vectors: { embedding: [0, 1, 0, 0] }, fields: { tags: ['采集下发'], scope: 's1' } },
  { id: 'd4', vectors: { embedding: [0, 0, 1, 0] }, fields: { tags: [], scope: 's1' } },
  { id: 'd5', vectors: { embedding: [0, 0, 0, 1] }, fields: { scope: 's1' } },
  { id: 'd6', vectors: { embedding: [0.8, 0.2, 0, 0] }, fields: { tags: ['api', '采集下发'], scope: 's2' } },
];
const st = c.insertSync(docs);
rec('V0', '批量写入 6 条', st.every((s) => s.ok), st.filter((s) => !s.ok));

function q(expr, vec = [1, 0, 0, 0], topk = 10) {
  return c.querySync({ fieldName: 'embedding', vector: vec, topk, filter: expr });
}

// ── V4：CONTAIN_ANY ──
for (const [label, expr, expect] of [
  ['CONTAIN_ANY 单值', `tags CONTAIN_ANY ('api')`, ['d1', 'd2', 'd6']],
  ['CONTAIN_ANY 多值(OR)', `tags CONTAIN_ANY ('api','采集下发')`, ['d1', 'd2', 'd3', 'd6']],
  ['CONTAIN_ALL 双值', `tags CONTAIN_ALL ('api','decision')`, ['d1']],
]) {
  try {
    const ids = q(expr).map((h) => h.id).sort();
    rec(`V4-${label}`, expr, JSON.stringify(ids) === JSON.stringify(expect.slice().sort()),
      { ids, 期望: expect.slice().sort() });
  } catch (err) {
    rec(`V4-${label}`, expr, false, String(err?.message ?? err).slice(0, 160));
  }
}

// ── V5：中文 + and 组合 ──
try {
  const expr = `tags CONTAIN_ANY ('采集下发') AND scope = 's1'`;
  const ids = q(expr).map((h) => h.id).sort();
  rec('V5', '中文标签 + and scope', JSON.stringify(ids) === JSON.stringify(['d3']), { ids, expr });
} catch (err) {
  rec('V5', '中文标签 + and', false, String(err?.message ?? err).slice(0, 160));
}

// ── V6：listIds ──
try {
  const ids = c.listIdsSync({ filter: `tags CONTAIN_ANY ('api')`, limit: 100 });
  rec('V6', 'listIds 按数组过滤', JSON.stringify(ids?.sort()) === JSON.stringify(['d1', 'd2', 'd6']), ids);
} catch (err) {
  rec('V6', 'listIds 按数组过滤', false, String(err?.message ?? err).slice(0, 160));
}

// ── V7：数组为空 / 缺字段时，NOT CONTAIN_ANY 是否等价"无标签" ──
try {
  const expr = `NOT (tags CONTAIN_ANY ('api','decision','采集下发'))`;
  const ids = q(expr).map((h) => h.id).sort();
  rec('V7', 'NOT CONTAIN_ANY = 无标签', JSON.stringify(ids) === JSON.stringify(['d4', 'd5']), { ids, 期望: ['d4', 'd5'] });
} catch (err) {
  rec('V7', 'NOT CONTAIN_ANY = 无标签', false, String(err?.message ?? err).slice(0, 160));
}

// ── V8：deleteByFilter ──
try {
  const s = c.deleteByFilterSync?.(`tags CONTAIN_ANY ('api')`);
  const left = c.listIdsSync({ filter: `scope = 's1'`, limit: 100 }) ?? [];
  rec('V8', 'deleteByFilter 按数组删', !!s?.ok, { status: s?.code, 剩余: left.sort() });
} catch (err) {
  rec('V8', 'deleteByFilter 按数组删', false, String(err?.message ?? err).slice(0, 160));
}

console.log('\n──────── 汇总 ────────');
console.log(`通过 ${results.filter((r) => r.ok).length} / ${results.length}`);
try { c.closeSync?.(); } catch {}
fs.rmSync(DB, { recursive: true, force: true });
fs.writeFileSync(path.join(import.meta.dirname, 'result2.json'), JSON.stringify(results, null, 2));