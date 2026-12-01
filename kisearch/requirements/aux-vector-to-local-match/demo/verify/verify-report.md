# R-01 验证报告：zvec 数组标签字段（方案路径二）

> 验证日期：2026-12-01
> 对应需求：REQ-20261130-001（tag 体系重构）
> 验证对象：`@zvec/zvec@0.8.0` + `@zvec/bindings-linux-x64`
> 原型目录：`.demo-verify/R-01_array-tag-field/`（6 个 probe 脚本，共 47 项断言）

---

## 结论先行

| 结论 | 判定 |
|------|------|
| 数组标签字段 + 引擎内包含过滤 | ✅ **可行**，比预期更完整 |
| 一份内容一条向量、多标签存数组 | ✅ **可行** |
| 项目侧改造量 | ⚠️ **需改 3 个引擎封装文件**，非零成本 |
| 无标签文档的过滤语义 | ❌ **有坑，必须按"写空数组"约束落地** |
| 单次过滤值数量上限 | ⚠️ **32 个**，超过需分批 |

**整体结论：⚠️ 有条件通过。** 方案本身成立，但有两条硬约束必须在设计文档里写死。

---

## 一、验证了什么

| 编号 | 验证项 | 结论 | 证据 |
|------|--------|------|------|
| V1 | `ARRAY_STRING` 能否用于字段 schema | ✅ 通过 | probe.mjs V1 |
| V2 | 数组字段能否建 INVERT 倒排索引 | ✅ 通过 | probe.mjs V2 |
| V3 | 写入 JS 数组、读回是否为数组 | ✅ 通过 | probe.mjs V3b / probe6 V0b |
| V4 | 包含式过滤语法 | ✅ 通过（语法特殊） | probe2 V4 / probe5 |
| V5 | 中文标签值 | ✅ 通过 | probe2 V5 |
| V6 | 纯标量过滤（不带向量字段） | ✅ 通过 | probe3 V2 |
| V7 | 与 scope 等其他条件 AND/OR 组合 | ✅ 通过 | probe4 V2/V3 |
| V8 | `deleteByFilter` 按数组删 | ✅ 通过 | probe3 V4 |
| V9 | 检索结果直接投影 tags 字段 | ✅ 通过 | probe.mjs V7 |
| V10 | 空数组/缺字段的过滤语义 | ❌ **有坑** | probe6 V1/V4 |
| V11 | 单次值数量上限 | ⚠️ **32 个** | probe5 V2/V3 |
| V12 | 否定写法 | ✅ 找到（`NOT` 后缀式） | probe4 V1 |

---

## 二、关键发现

### 2.1 语法不是 SQL 风格，且文档里没有

`@zvec/zvec` 的类型定义（`index.d.ts`）只有 `filter?: string`，**完全没写语法**。README 也没有。

真实语法是从原生库二进制里逆出来的：

```bash
strings node_modules/@zvec/bindings-linux-x64/zvec_node_binding.node | grep -i contain
# → CONTAIN_ALL / CONTAIN_ANY
```

**正确写法**：

```sql
tags CONTAIN_ANY ('api')                              -- 含 api
tags CONTAIN_ANY ('api','采集下发')                    -- 含任一（OR）
tags CONTAIN_ALL ('api','decision')                   -- 同时含两个（AND）
scope = 's1' AND tags CONTAIN_ANY ('api')             -- 组合正常
```

**无效写法**（全试过，均报错）：

```sql
tags ANY 'api'              -- syntax error
tags CONTAINS 'api'         -- syntax error
contains(tags, 'api')       -- syntax error
array_contains(tags,'api')  -- syntax error
'api' IN tags               -- syntax error
tags = 'api'                -- "Contain_* rel expr only works with array data type"
tags LIKE '%api%'           -- "filter to data type is not supported"
NOT (tags CONTAIN_ANY (..)) -- syntax error
!(...)                      -- lexer error
```

**否定必须写成后缀式**：

```sql
tags NOT CONTAIN_ANY ('aux')   -- ✅ 可用
NOT tags CONTAIN_ANY ('aux')   -- ❌ 报错
```

### 2.2 「空值三态」不一致 —— 这是必须写死的第一条约束

数组字段有三种"空"，读回形态不同：

| 写入方式 | 读回 | `CONTAIN_ANY` | `NOT CONTAIN_ANY` |
|---------|------|--------------|------------------|
| `tags: []` | `[]`（Array） | 不命中 ✅ | **命中** ✅ |
| `tags: ['']` | `['']`（Array） | 不命中 ✅ | **命中** ✅ |
| 不写 `tags` 字段 | `undefined` | 不命中 ✅ | **不命中** ❌ |
| `tags: null` | **写入直接被拒** | — | — |

实测（probe6 V1）：`tags NOT CONTAIN_ANY ('aux')` 只返回 2 条（`empty_arr`、`empty_str`），`no_field` 被漏掉。

**后果**：如果"普通文档不写 tags 字段"，那么任何"排除某些标签"的过滤都会把这批文档一起漏掉。

> 本项目里正好有这种场景：`contentVectorTags()` 要按 tag 白名单检索内容向量，删文档时用它做兜底反查（`delete-relation.ts:667`、`visibility-index.ts:305`）。

**约束**：数组字段必须**恒写**，无标签时写 `[]`，禁止不写字段或写 `null`。

### 2.3 单次最多 32 个值 —— 必须写死的第二条约束

```text
tags CONTAIN_ANY (32 个值)  → ✅ 通过
tags CONTAIN_ANY (33 个值)  → ❌ "Contain_* rel expr only support list size no more than 32"
```

**分批 OR/AND 可行**（probe5 V4/V5）：40 个值拆成 2×20 后正常，表达式长度约 270 字符。

**对本项目的影响**：monitor-memory 实测有 **226 个 tag**（`ki tag list`）。如果某处需要"排除全部辅助标签"或"在全部标签里 OR 检索"，必须自动分批。目前的 `buildScopeTagFilter`（`vector-client.ts:1586-1594`）会把所有 tag 拼成一个 `or` 数组，编译后就是 `(a='x' OR a='y' OR ...)` 单值等号形式——**改造成数组后如果直接翻译成 `CONTAIN_ANY(全部值)`，226 个标签会直接报错**。

### 2.4 项目侧要改的地方（非零成本）

zvec 原生支持，但项目自己的封装层不支持：

| 文件 | 现状 | 需要改什么 |
|------|------|-----------|
| `src/zvec-engine/types.ts:24` | `dataType: 'STRING' \| 'BOOL' \| ...`（8 种标量） | 加 `'ARRAY_STRING'` |
| `src/zvec-engine/types.ts:95-99` | `Filter` 只有 `== != > < >= <=` | 加 `{ field, op: 'contain_any' \| 'contain_all', values: string[] }` |
| `src/zvec-engine/types.ts` | `ScalarValue = string \| number \| boolean` | 加 `string[]` |
| `src/zvec-engine/schema/builder.ts:27-36` | `SCALAR_DATA_TYPE_MAP` 8 项 | 加 `ARRAY_STRING: ZVecDataType.ARRAY_STRING` |
| `src/zvec-engine/filter/compiler.ts:76-77` | 编译成 `field = value` | 新增 `CONTAIN_ANY(...)` 分支 + 32 值分批 |
| `src/zvec-engine/filter/compiler.ts:80-92` | `validateValue` 拒绝非标量 | 允许 `string[]` |
| `src/zvec-engine/schema/validator.ts` | 校验标量类型 | 加数组类型校验 |

**估算**：6 个文件、约 150 行改动，其中 `compiler.ts` 的分批逻辑是新增复杂度。

> ⚠️ 这里有个隐藏风险：`src/zvec-engine/` 有 130 个测试用例（`package.json` 的 `test:zvec-engine`）。改 `types.ts` 的 `ScalarValue` 会波及所有用到它的地方，需要跑全量回归。

---

## 三、验证过程

6 个脚本，逐轮递进（后一轮基于前一轮的报错信息调整）：

| 脚本 | 目的 | 结果 |
|------|------|------|
| `probe.mjs` | 盲试 SQL 风格语法 | 3/13（从报错里挖到 `Contain_*` 线索） |
| `probe2.mjs` | 用 `CONTAIN_ANY/ALL` | 5/8（核心能力确认） |
| `probe3.mjs` | NOT / 纯标量 / deleteByFilter | 4/7 |
| `probe4.mjs` | NOT 语法收尾 + 组合场景 | 3/7（找到后缀式 NOT） |
| `probe5.mjs` | 32 上限 + 分批 | 4/5（边界确认） |
| `probe6.mjs` | 空值三态 | 5/7（发现最大坑） |

失败项中，`probe.mjs` 的 10 项全是语法猜错（已由 probe2 纠正），`probe6` 的 2 项是**有意验证"预期失败"**（`tags: null` 被拒、`no_field` 在 NOT 下不可见）。

真实失败 0 项。

---

## 四、对需求的影响

### 4.1 路径二可行，但收益需要重算

| 项 | 现状（一标签一向量） | 路径二（数组字段） |
|---|---|---|
| ai-docs 向量数 | 39464 | 21601（**-45%**） |
| 一份内容多标签 | 多 doc，每 tag 一个 docId | 单 doc，tags 数组 |
| `--tags` 过滤精度 | 精确（引擎内） | 精确（引擎内） |
| 引擎改动 | 无 | 6 文件 ~150 行 + 32 值分批 |
| 无标签文档 | 有 `ki-search` 兜底 | **必须写 `[]`**，否则过滤漏召回 |

### 4.2 与"三 tag 全删"的关系

删除 `ki-search` 后，正文向量不再有"内置标签"，但仍需要 `tags` 字段承载用户标签。数组方案让"正文 + 多个用户标签"变成一条向量，正好解决"无标签文档没向量"的问题——

```text
旧： ki-search 一条 + api 一条 + decision 一条    （3 条向量）
新： tags: []                                     （1 条，无标签）
     tags: ['api']                                （1 条）
     tags: ['api','decision']                     （1 条）
```

但前提是 `tags` 字段恒写（约束 2.2）。

### 4.3 建议的落地形态

如果走路径二，`COLLECTION_SCALAR_FIELDS` 这样改：

```ts
// 现状（vector-client.ts:632-637）
{ name: TAG_FIELD, dataType: 'STRING', indexed: true },

// 改为
{ name: TAG_FIELD, dataType: 'ARRAY_STRING', indexed: true },
```

而 `buildScopeTagFilter` 的 tag 分支改成：

```ts
// 现状：单值等号 or 链
const tagConds = cleaned.map((t) => ({ field: TAG_FIELD, op: '==', value: t }));
// 改为：一次 CONTAIN_ANY（超过 32 个自动分批 OR）
return { and: [scopeCond, { field: TAG_FIELD, op: 'contain_any', values: cleaned }] };
```

---

## 五、遗留问题（需在设计中明确）

| # | 问题 | 影响 | 建议 |
|---|------|------|------|
| 1 | 32 值上限怎么处理 | monitor-memory 226 个 tag | `compiler.ts` 内部自动分批（对调用方透明），但要防表达式过长（226/32≈8 批，约 1600 字符） |
| 2 | `tags: []` 恒写怎么保证 | 任何漏写都导致过滤漏召回 | 在 `vectorStore`/`vectorBulkStore` 里兜底：`tags ?? []`，**不要**写 `undefined` |
| 3 | 存量数据怎么迁移 | 老数据 tag 是单值 STRING | 按之前的决定：删 scope 重导，不做迁移 |
| 4 | `zvec-engine` 130 个测试 | 改 `ScalarValue` 类型会波及 | 改完跑 `npm run test:zvec-engine` |
| 5 | 引擎版本升级风险 | 语法是逆出来的，非官方文档 | 在 `compiler.ts` 里加注释注明来源 + 加一个契约测试锁住语法 |

---

## 六、决策建议

**路径二（数组字段）✅ 推荐采用**，理由：

1. 引擎原生支持，不是 hack
2. 向量数降 45%，且"一份内容一份向量"语义清晰
3. 过滤在引擎内完成，不像路径三要应用层后筛（会少于 limit）
4. 顺带解决"无标签文档没向量"的死结

**但必须先接受两条约束**（否则会陷入静默漏召回）：

- 数组字段恒写 `[]`，禁止 `undefined` / `null`
- 32 值上限在 `compiler.ts` 内部自动分批

**工作量评估**：引擎层 6 文件 ~150 行 + 分批逻辑，加上 `search.ts` / `vector-client.ts` 的调用方适配，总计约 300 行改动。比"一标签一向量"多，但换来 -45% 向量数和更清晰的语义。