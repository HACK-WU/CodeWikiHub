/**
 * R-01 —— zvec 数组标量字段（STRING_ARRAY）+ 包含式过滤 可行性验证
 *
 * 验证目的（对应需求：用户标签不再"一标签一向量"，改为一份内容一条向量 + tags 数组字段）：
 *   V1. ZVecDataType.ARRAY_STRING 能否用于 ZVecFieldSchema 建表
 *   V2. 数组字段能否建 INVERT 倒排索引
 *   V3. 写入时 fields 传 JS 数组能否落库、读出类型是什么
 *   V4. filter 表达式能否做"数组包含某值"的判定（语法未知 → 逐个试）
 *   V5. 若 V4 通过，包含式过滤 + 向量检索能否组合
 *   V6. 若 V4 不通过，退路：单个自定义标签仍可过滤（单值语义）
 *
 * 不验证：性能、多维召回质量、与项目 ZvecEngine 封装层的集成。
 *
 * 运行：node .demo-verify/R-01_array-tag-field/probe.mjs
 */

import { ZVecCreateAndOpen, ZVecCollectionSchema, ZVecDataType, ZVecIndexType } from '@zvec/zvec';
import fs from 'node:fs';
import path from 'node:path';

const DB = path.join(import.meta.dirname, 'db');

function reset() {
  fs.rmSync(DB, { recursive: true, force: true });
}

const results = [];
function record(id, name, ok, detail) {
  results.push({ id, name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${id} ${name}`);
  if (detail !== undefined) console.log(`   ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
}

function main() {
  reset();

  // ── V1 + V2：建表，数组字段 + INVERT 索引 ──
  let collection;
  try {
    const schema = new ZVecCollectionSchema({
      name: 'demo',
      vectors: { name: 'embedding', dataType: ZVecDataType.VECTOR_FP32, dimension: 4 },
      fields: [
        {
          name: 'tags',
          dataType: ZVecDataType.ARRAY_STRING,
          nullable: true,
          indexParams: { indexType: ZVecIndexType.INVERT, enableRangeOptimization: false },
        },
        { name: 'scope', dataType: ZVecDataType.STRING, nullable: true,
          indexParams: { indexType: ZVecIndexType.INVERT, enableRangeOptimization: false } },
      ],
    });
    collection = ZVecCreateAndOpen(DB, schema);
    record('V1', 'ARRAY_STRING 字段建表', true, 'schema 创建成功');
    record('V2', 'ARRAY_STRING + INVERT 倒排索引', true, '索引参数被接受');
  } catch (err) {
    record('V1', 'ARRAY_STRING 字段建表', false, String(err?.message ?? err));
    record('V2', 'ARRAY_STRING + INVERT 倒排索引', false, '跳过（建表失败）');
    console.log('\n建表失败，后续全部不可测。');
    return;
  }

  // ── V3：写入数组、读回 ──
  const docs = [
    { id: 'd1', vectors: { embedding: [1, 0, 0, 0] }, fields: { tags: ['api', 'decision'], scope: 's1' } },
    { id: 'd2', vectors: { embedding: [0.9, 0.1, 0, 0] }, fields: { tags: ['api'], scope: 's1' } },
    { id: 'd3', vectors: { embedding: [0, 1, 0, 0] }, fields: { tags: ['采集下发'], scope: 's1' } },
    { id: 'd4', vectors: { embedding: [0, 0, 1, 0] }, fields: { tags: [], scope: 's1' } },
    { id: 'd5', vectors: { embedding: [0, 0, 0, 1] }, fields: { scope: 's1' } }, // 无 tags 字段
  ];
  try {
    const st = collection.insertSync(docs);
    const failed = st.filter((s) => s.code !== 0);
    record('V3', '写入数组/空数组/缺字段', failed.length === 0,
      failed.length ? failed.map((f) => `${f.id}:${f.message}`) : '5 条全部写入');
  } catch (err) {
    record('V3', '写入数组', false, String(err?.message ?? err));
    return;
  }

  // 读回类型
  try {
    const got = collection.fetchSync(['d1', 'd4', 'd5']);
    const byId = Object.fromEntries((got ?? []).map((d) => [d.id, d.fields]));
    record('V3b', '数组字段读回形态', true, {
      d1_tags: byId.d1?.tags,
      d1_type: Array.isArray(byId.d1?.tags) ? 'Array' : typeof byId.d1?.tags,
      d4_tags: byId.d4?.tags,
      d5_tags: byId.d5?.tags,
    });
  } catch (err) {
    record('V3b', '读回', false, String(err?.message ?? err));
  }

  // ── V4：包含式过滤语法试探 ──
  const candidates = [
    ['ANY', `tags ANY 'api'`],
    ['CONTAINS', `tags CONTAINS 'api'`],
    ['contains()', `contains(tags, 'api')`],
    ['array_contains', `array_contains(tags, 'api')`],
    ['IN', `'api' IN tags`],
    ['等号', `tags = 'api'`],
    ['LIKE 通配', `tags LIKE '%api%'`],
  ];
  const accepted = [];
  for (const [label, expr] of candidates) {
    try {
      const hits = collection.querySync({ fieldName: 'embedding', vector: [1, 0, 0, 0], topk: 10, filter: expr });
      const ids = (hits ?? []).map((h) => h.id).sort();
      const expect = ['d1', 'd2'];
      const pass = JSON.stringify(ids) === JSON.stringify(expect);
      record(`V4-${label}`, `filter: ${expr}`, pass, { ids, 期望: expect });
      if (pass) accepted.push(expr);
    } catch (err) {
      record(`V4-${label}`, `filter: ${expr}`, false, String(err?.message ?? err).slice(0, 140));
    }
  }

  // ── V5：包含式过滤 + 中文值 ──
  const cnExpr = accepted[0];
  if (cnExpr) {
    try {
      const expr = cnExpr.replace(/'api'/, `'采集下发'`);
      const hits = collection.querySync({ fieldName: 'embedding', vector: [0, 1, 0, 0], topk: 10, filter: expr });
      const ids = (hits ?? []).map((h) => h.id).sort();
      record('V5', `中文标签过滤: ${expr}`, JSON.stringify(ids) === JSON.stringify(['d3']), { ids });
    } catch (err) {
      record('V5', '中文标签过滤', false, String(err?.message ?? err).slice(0, 140));
    }
  } else {
    record('V5', '中文标签过滤', false, '跳过（V4 无可用语法）');
  }

  // ── V6：listIds 按数组过滤（扫全量时要用） ──
  if (cnExpr) {
    try {
      const expr = cnExpr.replace(/'api'/, `'api'`);
      const ids = collection.listIdsSync?.({ filter: expr, limit: 100 }) ?? 'no listIdsSync';
      record('V6', `listIds 按数组过滤`, Array.isArray(ids), ids);
    } catch (err) {
      record('V6', 'listIds 按数组过滤', false, String(err?.message ?? err).slice(0, 140));
    }
  }

  // ── V7：数组字段能不能直接 outputFields 取 ──
  try {
    const hits = collection.querySync({
      fieldName: 'embedding', vector: [1, 0, 0, 0], topk: 10, outputFields: ['tags'],
    });
    record('V7', '检索结果直接投影 tags 字段', true, (hits ?? []).slice(0, 2).map((h) => ({ id: h.id, tags: h.fields?.tags })));
  } catch (err) {
    record('V7', '检索结果投影 tags', false, String(err?.message ?? err).slice(0, 140));
  }

  // ── 汇总 ──
  console.log('\n──────── 汇总 ────────');
  console.log(`通过 ${results.filter((r) => r.ok).length} / ${results.length}`);
  console.log(`可用语法: ${accepted.length ? accepted.join(' | ') : '无'}`);
  try { collection.closeSync?.(); } catch {}
  reset();
  fs.writeFileSync(
    path.join(import.meta.dirname, 'result.json'),
    JSON.stringify({ results, accepted }, null, 2),
  );
}

main();