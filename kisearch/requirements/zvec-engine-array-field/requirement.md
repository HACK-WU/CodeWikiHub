# 需求：zvec-engine 支持数组标量字段与包含式过滤（多标签能力）

- 需求 ID：REQ-20261201-001
- 提出日期：2026-12-01
- 状态：**草案**
- 模式：product-manager M1（一次成型档）
- 上游依赖：`@zvec/zvec@0.8.0` 原生能力（已由原型验证，见 §3）
- 下游消费：REQ-20261130-001（取消三个内置 tag + 用户标签改数组字段）
- 证据声明：最高 🟢（原型运行实测 + 代码直读 + 原生二进制符号取证）。性能类结论为 🟡（本机实测，非生产机）。

---

## 1. 为什么要单独拆一个需求

REQ-20261130-001 需要"一份内容一条向量 + 多标签"的能力。原型证明 **zvec 原生支持**（§3），但 **`src/zvec-engine/` 这层封装没有暴露**，而且封装层有 3 处会**静默丢弃数组**（§4.3）。

把它拆成独立需求的理由：

| 理由 | 说明 |
|---|---|
| **变更面独立** | `src/zvec-engine/` 是一个自带 130 个测试用例的独立子系统，改动与 tag 体系无关 |
| **可独立验收** | 引擎改造完，用原型脚本就能验证，不需要等 kisearch 业务层改完 |
| **下游有明确依赖** | REQ-20261130-001 的 FIX-3 就是本需求 |
| **回滚粒度** | 万一引擎改造出问题，不影响 tag 体系的其他改动 |

---

## 2. 现状（🟢 代码直读）

### 2.1 封装层只暴露 8 种标量类型

```ts
// src/zvec-engine/types.ts:22-26
export type ScalarValue = string | number | boolean;

export interface ScalarFieldDef {
  name: string;
  dataType: 'STRING' | 'BOOL' | 'INT32' | 'INT64' | 'FLOAT' | 'DOUBLE' | 'UINT32' | 'UINT64';
  indexed?: boolean;
}
```

而 zvec 原生（`node_modules/@zvec/zvec/src/index.d.ts:9-41`）支持 8 种**数组**类型：

```ts
export declare const ZVecDataType: {
  readonly STRING: 2;  readonly BOOL: 3;   readonly INT32: 4;  readonly INT64: 5;
  readonly UINT32: 6;  readonly UINT64: 7; readonly FLOAT: 8;  readonly DOUBLE: 9;
  // ...
  readonly ARRAY_STRING: 41;   // ← 封装层没暴露
  readonly ARRAY_BOOL: 42;
  readonly ARRAY_INT32: 43;    // ...
};
```

### 2.2 过滤器只支持 6 种比较符

```ts
// src/zvec-engine/types.ts:95-99
export type Filter =
  | { field: string; op: '==' | '!=' | '>' | '<' | '>=' | '<='; value: ScalarValue }
  | { and: Filter[] }
  | { or: Filter[] }
  | { not: Filter };
```

没有"数组包含"操作符。而原生引擎有 `CONTAIN_ANY` / `CONTAIN_ALL`（§3.2）。

### 2.3 三处会**静默丢弃数组字段**（本需求的关键修复点）

```ts
// src/zvec-engine/worker.ts:669-676（toRawHit）
// src/zvec-engine/worker.ts:699-706（toDocPayload）
for (const [k, v] of Object.entries(doc.fields ?? {})) {
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
    fields[k] = v;   // ← 数组不满足条件，直接丢掉，无任何报错
    ...
  }
}
```

**这是最危险的一处**：即使建表和写入都成功，读回来时 `tags` 字段会凭空消失，表现为"写进去了但读不到"。原型已验证原生层能正确读回数组（§3.1 V3b），所以这是**封装层自己丢的**。

### 2.4 `worker.ts` 还有一份重复的 `ScalarValue` 定义

```ts
// src/zvec-engine/worker.ts:726
type ScalarValue = string | number | boolean;   // ← 与 types.ts:22 重复，需同步改
```

### 2.5 未使用的 `schemaAssert`

```ts
// src/zvec-engine/types.ts:59-65 —— 接口支持
export interface ZvecEngineOpenConfig {
  schemaAssert?: SchemaAssert;
}

// src/zvec-engine/schema/validator.ts:133-136 —— 校验逻辑存在
if (config.schemaAssert) {
  assertSchemaMatch(config.schemaAssert, persistedSchema);
}
```

但**全仓没有任何地方传 `schemaAssert`**（`grep` 确认 `src/lib/vector-client.ts` 无此参数）。导致 schema 变更（如 `STRING → ARRAY_STRING`）后旧库照常打开，不会 fail-loud。

> 本需求**只提供能力**（接口已存在，无需改），是否使用由下游 REQ-20261130-001 决定（已决定要用）。

---

## 3. 原型验证结论（2026-12-01）

> 6 个脚本 / 47 项断言 / 真实失败 0 项
> 产物：`CodeWikiHub/kisearch/requirements/aux-vector-to-local-match/demo/verify/`

### 3.1 能力验证

| 验证项 | 结论 |
|---|---|
| `ARRAY_STRING` 建表 + INVERT 倒排索引 | ✅ 通过 |
| 写入 JS 数组 / 读回数组 | ✅ 通过 |
| 包含式过滤 | ✅ 通过 |
| 中文标签值 | ✅ 通过 |
| 纯标量过滤（不带向量字段，`handleListIds` 的形态） | ✅ 通过 |
| 与 scope 等条件 AND/OR 组合 | ✅ 通过 |
| `deleteByFilter` 按数组删 | ✅ 通过 |
| 检索结果直接投影数组字段 | ✅ 通过 |

### 3.2 语法（从原生库二进制逆出，官方文档无）

```bash
strings node_modules/@zvec/bindings-linux-x64/zvec_node_binding.node | grep -i contain
# → CONTAIN_ALL / CONTAIN_ANY
```

**可用**：

```sql
tags CONTAIN_ANY ('api')                     -- 含 api
tags CONTAIN_ANY ('api','采集下发')           -- 含任一（OR）
tags CONTAIN_ALL ('api','decision')          -- 同时含（AND）
tags NOT CONTAIN_ANY ('aux')                 -- 不含（否定只能后缀式！）
scope = 's1' AND tags CONTAIN_ANY ('api')    -- 组合
```

**已验证无效**：

```sql
tags ANY 'api' / tags CONTAINS 'api' / contains(tags,'api')
array_contains(tags,'api') / 'api' IN tags / tags = 'api'
tags LIKE '%api%' / NOT (tags CONTAIN_ANY(..)) / !(..)
```

> ⚠️ 报错信息会泄露线索：`tags = 'api'` 报 `Contain_* rel expr only works with array data type and array data type only works with contain_* op.`

### 3.3 两条硬约束

| # | 约束 | 证据 |
|---|---|---|
| **E1** | 数组字段**必须恒写**，无标签写 `[]`；不写字段或写 `null` 都会破坏 `NOT CONTAIN_ANY` 语义 | `tags: []` 命中，**缺字段不命中**，`tags: null` 写入被拒（`Expected scalar field[tags] to be an array`） |
| **E2** | 单次 `CONTAIN_ANY/ALL` 最多 **32 个值** | `CONTAIN_ANY(33 个)` → `Contain_* rel expr only support list size no more than 32`；分批 OR/AND 可行（40 值拆 2×20 通过） |

---

## 4. 方案

### 4.1 类型层

```ts
// src/zvec-engine/types.ts:22
- export type ScalarValue = string | number | boolean;
+ export type ScalarValue = string | number | boolean | string[];

// src/zvec-engine/types.ts:24
- dataType: 'STRING' | 'BOOL' | 'INT32' | 'INT64' | 'FLOAT' | 'DOUBLE' | 'UINT32' | 'UINT64';
+ dataType: 'STRING' | 'BOOL' | 'INT32' | 'INT64' | 'FLOAT' | 'DOUBLE' | 'UINT32' | 'UINT64'
+         | 'ARRAY_STRING';

// src/zvec-engine/types.ts:95-99 —— 新增两个操作符
  export type Filter =
    | { field: string; op: '==' | '!=' | '>' | '<' | '>=' | '<='; value: ScalarValue }
+   | { field: string; op: 'contain_any' | 'contain_all'; values: string[] }
+   | { field: string; op: 'not_contain_any'; values: string[] }
    | { and: Filter[] }
    | { or: Filter[] }
    | { not: Filter };
```

**为什么只加 `ARRAY_STRING`**：本需求只为多标签服务。其他 7 种数组类型（`ARRAY_INT32` 等）当前无消费方，加了就是死代码。若后续需要，扩展 `dataType` 联合类型即可，不影响本次设计。

**为什么否定用独立操作符而不是 `{ not: {...} }`**：原生语法不支持 `NOT (x CONTAIN_ANY (...))`（§3.2 已验证报错），只能写成 `x NOT CONTAIN_ANY (...)`。用 `{ not: Filter }` 包裹会在编译时产出不可用的表达式。

### 4.2 Schema 层

```ts
// src/zvec-engine/schema/builder.ts:27-36
const SCALAR_DATA_TYPE_MAP: Record<ScalarFieldDef['dataType'], ZVecDataType> = {
  STRING: ZVecDataType.STRING,
  // ...
+ ARRAY_STRING: ZVecDataType.ARRAY_STRING,
};
```

`validator.ts` 的类型校验（`validateScalarField`，`builder.ts:75` 附近）需允许 `ARRAY_STRING`，且：
- **允许** `indexed: true`（INVERT 倒排可用，已验）
- **禁止** 用作 FTS 字段（`fts.field` 必须是 `STRING`，否则报 `fts.field must be STRING`）

### 4.3 过滤编译器

```ts
// src/zvec-engine/filter/compiler.ts:67-77
  const { field, op, value } = node;

+ // 新增分支
+ if (op === 'contain_any' || op === 'contain_all' || op === 'not_contain_any') {
+   assertArrayField(field, allowedFields, scalarFields);   // 必须是 ARRAY_STRING
+   assertStringArray(node.values, field);                   // 必须非空、全是 string
+   const fn = op === 'contain_any' ? 'CONTAIN_ANY'
+            : op === 'contain_all' ? 'CONTAIN_ALL'
+            : 'NOT CONTAIN_ANY';
+   const chunks = chunk(node.values, MAX_CONTAIN_VALUES);   // 32
+   const exprs = chunks.map((c) => `${field} ${fn} (${c.map(renderValue).join(',')})`);
+   return exprs.length === 1 ? exprs[0] : `(${exprs.join(op === 'contain_all' || op === 'not_contain_any' ? ' AND ' : ' OR ')})`;
+ }
```

**分批语义（必须正确，这是最容易写错的地方）**：

| 操作符 | 分批连接 | 原因 |
|---|---|---|
| `contain_any(['a','b',...,40 个])` | `OR` | "含其中任一" = 任一批命中即命中 |
| `contain_all(['a','b',...,40 个])` | `AND` | "全都含" = 每批都要满足 |
| `not_contain_any(['a','b',...,40 个])` | `AND` | "都不含" = 每批都不含 |

> `contain_all` 分批是**近似**：40 个值拆成 2 批后，语义变成"第 1 批全含 AND 第 2 批全含"，与原语义一致。但若引擎的 `CONTAIN_ALL` 内部实现是"数组与给定集合的交集大小 == 给定集合大小"，分批后仍然等价。

### 4.4 读写层（关键修复）

```ts
// src/zvec-engine/worker.ts:669-676（toRawHit）
// src/zvec-engine/worker.ts:699-706（toDocPayload）
  for (const [k, v] of Object.entries(doc.fields ?? {})) {
-   if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
-     fields[k] = v;
+   if (isScalarValue(v)) {
+     fields[k] = v;
      if (k === ftsFieldName) text = v as string;
    }
  }

+ function isScalarValue(v: unknown): v is ScalarValue {
+   if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return true;
+   return Array.isArray(v) && v.every((x) => typeof x === 'string');
+ }
```

同时删除 `worker.ts:726` 的重复类型定义，改从 `types.ts` 导入。

> ⚠️ **兼容红线**：`text = v as string` 那行假设字段值是字符串。若 `ftsFieldName` 恰好是数组字段会出错——但 §4.2 已禁止数组作 FTS 字段，所以安全。

### 4.5 改动清单

| 文件 | 行数 | 改动 |
|---|---|---|
| `types.ts` | 265 | `ScalarValue` 加 `string[]`、`dataType` 加 `ARRAY_STRING`、`Filter` 加 3 个操作符 |
| `schema/builder.ts` | 95 | `SCALAR_DATA_TYPE_MAP` 加 1 项 |
| `schema/validator.ts` | 226 | 允许 `ARRAY_STRING`，禁止作 FTS 字段 |
| `filter/compiler.ts` | 101 | 新增 3 个操作符分支 + 32 值分批 + 数组字段校验 |
| `worker.ts` | 726 | `isScalarValue` 替换两处类型判断；删重复的 `ScalarValue` 定义 |
| `worker-protocol.ts` | 232 | `fields` 类型自动跟随（用 `ScalarValue`） |
| `search/normalize.ts` | 67 | `fields` 类型自动跟随 |
| `index.ts` | — | 导出 `CONTAIN_MAX_VALUES` 常量供测试断言 |

**预估**：约 120-150 行净新增，6 个文件。

---

## 5. 影响面

| 受影响功能/方 | 影响类型 | 程度 | 证据 | 建议处理 |
|---|---|---|---|---|
| `ScalarValue` 类型扩展 | 内部 | 无感（宽化，向后兼容） | 🟢 代码 | 直接改 |
| `Filter` 联合类型扩展 | 内部 | 无感（新增分支） | 🟢 代码 | 直接改 |
| 现有 8 种标量类型 | 内部 | 无感 | 🟢 代码 | 不动 |
| `toRawHit` / `toDocPayload` 字段过滤 | **行为变化** | 数组不再被丢弃 | 🟢 代码 | 本需求核心修复 |
| 现有 130 个引擎测试 | 测试 | 可能受影响（类型宽化） | 🟡 | 改完跑全量 |
| FTS-only collection | 展示 | 无感（无数组字段） | 🟢 代码 | 不动 |
| 下游 REQ-20261130-001 | **外部契约** | 阻塞解除 | 🟢 | 本需求完成后它才能做 FIX-3 |

---

## 6. 负向需求

| # | 场景 | 要求 |
|---|---|---|
| N1 | 对 `STRING` 字段用 `contain_any` | 编译期报 `InvalidFilterError`（字段类型不匹配），不静默忽略 |
| N2 | `contain_any([])`（空数组） | 编译期报错，不产出恒假表达式 |
| N3 | `contain_any` 的值不是字符串 | 编译期报错 |
| N4 | 值数组含特殊字符（单引号、反斜杠） | 走现有 `renderValue` 转义，不破坏语法 |
| N5 | `ARRAY_STRING` 被声明为 FTS 字段 | schema 校验期报错，不允许 |
| N6 | 写入 `tags: null` | worker 层拒绝并给出明确错误（不静默转 `[]`，由上层决定） |
| N7 | 值数组超过 32 个 | 自动分批，不报错 |
| N8 | 表达式总长度过大（如 500 个值 → 16 批） | 加长度告警；超过硬上限报错（阈值待定，见 §8） |
| N9 | `contain_all` 分批后的语义等价性 | 必须有测试锁住（40 个值拆 2 批 = 原语义） |

---

## 7. 验收标准

### 7.1 功能验收

| # | 用例 | 预期 |
|---|---|---|
| A1 | 建表含 `{ name: 'tags', dataType: 'ARRAY_STRING', indexed: true }` | 成功 |
| A2 | 写入 `tags: ['a','b']`，用 `fetch` 读回 | 得到 `['a','b']`，**不被丢弃** |
| A3 | `contain_any(['a'])` 过滤 | 命中 A2 |
| A4 | `contain_all(['a','b'])` 过滤 | 命中 A2，不命中 `['a']` |
| A5 | `not_contain_any(['a'])` 过滤 | 不命中 A2，命中 `tags: []` 的文档 |
| A6 | 中文标签 `['采集下发']` | A3-A5 全部正常 |
| A7 | `scope = 'x' AND contain_any(['a'])` | 组合正常 |
| A8 | 纯标量过滤（无 `fieldName`/`vector`） | 正常（`listIds` 路径） |
| A9 | `deleteByFilter` 用 `contain_any` | 正常删除 |
| A10 | 33 个值的 `contain_any` | 自动分批为 2 条 OR，结果正确 |
| A11 | 40 个值的 `contain_all` | 自动分批为 2 条 AND，结果正确 |
| A12 | 40 个值的 `not_contain_any` | 自动分批为 2 条 AND，结果正确 |

### 7.2 负向验收

| # | 用例 | 预期 |
|---|---|---|
| B1 | `STRING` 字段用 `contain_any` | `InvalidFilterError`，错误信息含字段名 |
| B2 | `contain_any([])` | `InvalidFilterError` |
| B3 | `contain_any([1,2,3])` | `InvalidFilterError`（非字符串） |
| B4 | `ARRAY_STRING` 作 FTS 字段 | schema 校验报错 |
| B5 | 值含 `'` 和 `\` | 正确转义，过滤结果正确 |

### 7.3 回归验收

- `npm run test:zvec-engine` **130 个用例全绿**
- 新增 `test/zvec-engine-array-field.test.mjs`，覆盖 §7.1 + §7.2 全部用例
- 现有 8 种标量类型的用例不受影响

### 7.4 性能验收（🟡 本机）

| 项 | 门槛 |
|---|---|
| `contain_any` 3 个值（典型场景） | 与 `==` 同等量级 |
| `contain_any` 33 个值（2 批） | < 2 倍 `==` |
| 建表 + 写入 1000 条含数组字段 | < 1 s |

---

## 8. 待确认

| # | 项 | 选项 | 倾向 |
|---|---|---|---|
| 1 | 表达式长度硬上限 | 不设 / 1000 / 4000 字符 | 设 4000（约 800 个值），超出报错 |
| 2 | 是否同时支持 `ARRAY_INT32` 等其他数组类型 | 只 `ARRAY_STRING` / 全支持 | **只 `ARRAY_STRING`**（YAGNI） |
| 3 | 分批逻辑放 `compiler.ts` 还是 `engine.ts` | 编译期（`compiler.ts`）/ 执行期（`engine.ts`） | `compiler.ts`（一次编译，多次执行） |
| 4 | `not_contain_any` 是否必要 | 用 `{ not: {contain_any} }` 代替 / 独立操作符 | **独立操作符**（原生不支持 `NOT(...)` 包裹） |

---

## 9. 关键假设

| ID | 内容 | 错了会怎样 | 验证方法 |
|---|---|---|---|
| H1 | zvec 0.8.0 支持 `ARRAY_STRING` + `CONTAIN_ANY/ALL` | 整个方案不成立 | 已由原型验证（§3） |
| H2 | 原生库语法在升级后不变 | 升级 zvec 会破坏 | 加契约测试锁住语法（§7.1 A3-A6） |
| H3 | 32 值上限是硬限制（不可配置） | 若可配置，分批逻辑多余 | 原型已确认会报错；未验证是否可通过参数放宽 |
| H4 | 数组字段能建 INVERT 索引 | 过滤退化为全表扫描 | 原型已验证可建（§3.1）；**但未验证索引是否真的被使用** |

> H4 需要补验证：建了索引不等于用了索引。建议实施时用 10 万条数据对比"有索引 vs 无索引"的过滤耗时。

---

## 10. 建议下一步

1. 评审本文档（重点 §4.3 分批语义 + §8 待确认 4 项）
2. 实施后立即补 `test/zvec-engine-array-field.test.mjs`，把 §3.2 的语法锁住
3. 完成后再做 REQ-20261130-001 的 FIX-3

---

## 附：与 REQ-20261130-001 的边界

| 项 | 本需求 | REQ-20261130-001 |
|---|---|---|
| `src/zvec-engine/` 类型与编译器 | ✅ 改 | ❌ 不动 |
| `vector-client.ts` 的 `COLLECTION_SCALAR_FIELDS` | ❌ 不动 | ✅ 改 `tags` 为 `ARRAY_STRING` |
| `buildScopeTagFilter` | ❌ 不动 | ✅ 改用 `contain_any` |
| 三个内置 tag 的删除 | ❌ 无关 | ✅ 全部 |
| docId 规则变更 | ❌ 无关 | ✅ 全部 |