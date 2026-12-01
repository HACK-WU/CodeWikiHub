# 需求：取消三个内置 tag（`ki-search` / `ki-relation` / `ki-path`），检索与匹配全面本地化

- 需求 ID：REQ-20261130-001
- 提出日期：2026-11-30
- 最后更新：2026-12-01（v5：按 PM 评审订正 §2.2 合计数字、§4.3 E1 前提与 upsert 风险、补 §4.5 读路径改造与两个既有缺陷）
- 状态：**草案**（需求已定，待评审 → 实施）
- 模式：product-manager M1（阶段 0 已确认）
- 证据声明：最高 🟢（代码直读 + 本机运行实测 + 原型验证 + 原生崩溃取证 + zvec 0.8.0 专项实测 22 组探针）。CPU/内存类结论为 🟡（同为 x86-64 Linux，但非用户生产机）。§4.8 路径规模数据本机无法复现，见 §10 #9。

---

## 0. 范围演变（v3 → v4）

| 版本 | 范围 | 触发 |
|---|---|---|
| v3（2026-11-30） | 只废弃 `ki-path` / `ki-relation` 两个**辅助** tag，`ki-search` 保留 | 原始需求 |
| **v4（2026-12-01）** | **三个内置 tag 全部取消**，`tags` 字段改为**数组**，检索/导入/重建全部重写 | 用户明确「`ki-search` 也删，不做兼容」 |

v4 相对 v3 的实质变化：

1. **`ki-search` 也删** → `docId` 规则变更，存量向量全部作废
2. **`tags` 字段从 `STRING` 改 `ARRAY_STRING`** → 一份内容一条向量，多标签存数组（原型已验，见 §4.3）
3. **chunk 不加任何前后缀**（v3 讨论中的 Relations 名字前缀方案**整条撤销**）
4. **`ki search` 不传 tags = 无 tag 过滤**（不再枚举全部 tag 再 OR）
5. **`ki group list` 模糊匹配改纯内存**（v3 已有，v4 保留并补充实现说明）

---

## 1. 用户诉求（原话）

**v3 原始诉求**：

> 针对这个问题，当前的实现是不是每个 group 是不是单独存储的。
> 可不可以这样，用一个内置的文档，存储全部的 group 路径，每行一个 group。
> 然后后续做 ki-path 向量检索改为，应用内容 text，全面模糊匹配，选出前几个，单行匹配最高的返回。
> 这样就不走 zvec 了，而且感觉也更节省资源，你觉得呢？

**v4 追加**：

> 现在做出以下调整
> 1、ki_search mcp 工具，不加标签就是无标签检索。不附加对 relation 和 group 的匹配。
> 2、chunk 以后，检测首个正文中是否存在 relation 名称，如果没有则在开头加上 relation 名称作为原数据，同一个文档的其他 chunk 不做
> 3、ki-path、ki-search、ki-relation 这三个内置 tag 取消。包括检索以及导入时，还有重建场景，都完全取消。
> 4、ki_group_list，依然支持模糊匹配，但是改为纯内存匹配。（当前前端页面就支持 group 路径和 relation 名称模糊匹配，也是纯内存，直接复用就可以了）

> ki-search 这个 tag 取消掉，感觉没有什么实际的价值。

> 不，ki-search，删除。不做兼容。代码改完以后，直接重建向量就可以了。

> 算了，那个 chunk 后不做任何操作，不在末尾也不在开头加文档名称了。

> --tags 保留后，用户标签还要不要为同一份内容多写一条向量？这里为什么要多写一份向量，就写一份加上标签不就得了？

**触发背景**：AI 对话一问就崩 daemon（SIGSEGV，exit 139），排查确证为 zvec 在 `ai-docs` 集合上做 `ki-path` 过滤检索时空指针解引用。详见 §2.1。

---

## 2. 现状（🟢 代码直读 + 运行实测）

### 2.1 触发本次需求的故障

```text
AI 对话提问
  └─ 工具 ki_group_list / 带 tags 检索
       └─ resolveGroupPath 第 7 步：ki-path 向量语义兜底        group-resolve.ts:192
            └─ zvec 检索 ai-docs 集合
                 └─ hnsw "Read vector failed" → "Get nullptr vector" → SIGSEGV
                      └─ daemon 退出（exit 139），SSE 连接被掐断
```

- 最小复现：`ki search -s ai-docs -q "知识地图" --tags ki-path --limit 5 --mode hybrid`
- **2026-12-01 复测**：zvec 升级到 0.8.0 后**不再 SIGSEGV**，改为返回引擎错误：
  `Read next record batch failed (fill_result): ExecutionError in Gandiva: prepare vector failed`
  → 崩溃面暂时不可见，但**根因（数据层损坏 + 兜底逻辑依赖 zvec）未变**
- 横向对照：`monitor` / `monitor-xperts` / `monitor-memory` / `nodemgr` 的 `ki-path` 检索**正常**
- **ai-docs 的 dense 检索已整体失效**：`ki search --tags ki-search` 的 `vectorScore` 全为 0（对照组 monitor 为 0.62），只有 FTS 分数非零
- 证据目录：`.debug/chat-daemon-crash-20261130/`

> 本需求不以修复 ai-docs 数据损坏为目标，但因为新逻辑不再走 zvec 的两个辅助 tag，且全量重建会覆盖该问题。

### 2.2 三个内置标签的现状

| 项 | `ki-path` | `ki-relation` | `ki-search` |
|---|---|---|---|
| 语义 | 每个 Group 一条，content = 路径段空格连接 | 每个 chunk 一条，content = `<relation>-NN` | 每个 chunk 一条，content = **正文** |
| 写入点 | `import.ts:1951`、`rebuild-vector.ts:362`、`visibility-queue.ts:184` | `import.ts:1944`、`visibility-queue.ts:171`、**`sync-relation.ts:884/1303`**、**`relation-edit-publish.ts:127`** | `import.ts:1870`、`sync-relation.ts:552/887/1307`、`relation-edit-publish.ts:106` |
| 消费点 | `group-resolve.ts:192`、**`query-group.ts:880/950`** | `get-module-info.ts:241`、`search.ts` 隐式 tag、`content-vector-match.ts:121`、`search.ts:702`（`resolveAuxHit`） | 全部检索默认路径 |
| 向量条数（实测 7 库） | **1053** | **21193** | **28141** |
| 占比 | 2.1% | 41.5% | 55.1% |

**逐库实测**（`ki tag list`，2026-12-01）：

| 库 | ki-search | ki-relation | ki-path | 自定义 tag | 总 scanned |
|---|---|---|---|---|---|
| ai-docs | 21601 | 17083 | 780 | **0** | 39464 |
| monitor-memory | 1068 | 1031 | 122 | 676 | 2897 |
| monitor-xperts | 2705 | 339 | 110 | 0 | 3154 |
| monitor | 870 | 850 | 33 | 0 | 1753 |
| nodemgr | 703 | 732 | 1 | 0 | 1436 |
| monitor-apigw-docs | 1035 | 1043 | 1 | 0 | 2079 |
| nodemgr-integration | 159 | 115 | 6 | 0 | 280 |
| **合计** | **28141** | **21193** | **1053** | **676** | **51063** |

> 合计行按上表逐列相加（每行四项之和 = 该行 scanned，7 行均已校验）。早前版本的 `25011 / ≈50387 / 47257 / 93.8%` 系混用了两个分母（把 ki-search 合计当成了总 scanned），已订正。
>
> v3 中"辅助向量 22246 条 / 43.6%"仍准确（= ki-relation + ki-path，分母 51063）。v4 追加 `ki-search` 后，**三个内置 tag 合计 50387 条，占 98.7%**。

### 2.3 存储真相

**User 猜想的「每个 group 单独存储」只对元数据成立，路径树是单文件。**

```text
<scope>/
├─ group-index.json            ← 全部 Group 路径（单文件，树形）★ 唯一权威
│                                ai-docs 912 节点 / 39KB；各库合计 1291 节点
└─ .relations/<groupPath>/
   └─ cache.json               ← 每个 Group 一份分片（hot_relations + keywords）
                                 ai-docs 810 个分片 / 2545 条 relation
```

⚠️ **两者不等价**（实测 ai-docs）：

| 来源 | 条目数 | 关系 |
|---|---|---|
| `group-index.json` 树 | **912** | 全集（含 102 个"只有路径、无文档"的组） |
| `.relations/*/cache.json` 分片 | **810** | 子集（只含有 relation 的组） |
| 差集 | 树独有 102 / 分片独有 0 | 树 ⊃ 分片 |

**结论**：路径补全必须用树（否则漏掉 102 个空组）；标题召回只能用分片（只有分片有 relation 名）。

### 2.4 关键发现：兜底质量早已失效

`mem → zvec` 迁移后（commit `69e5571`），`searchPath` 的阈值语义被改：

```ts
// path-search.ts:10-12（注释原文）
// ⚠️ 阈值语义变更：mem 版基于余弦分（0-1）阈值 0.75；vector 版返回 RRF 融合分
//   （量级远小于 1），故默认阈值改为 0（接受 top-1），由调用方做存在性二次校验来保证质量。
const DEFAULT_THRESHOLD = 0;
```

而调用方的「存在性校验」只检查路径是否存在，不检查像不像（`group-resolve.ts:186`）。

实测后果（monitor-memory）：

| 查询 | 返回 | 判断 |
|---|---|---|
| `完全不存在的分组名XYZ` | `系统配置与异常`（score 0.02） | ❌ 凭空给结果 |
| `告警收敛` | `数据流 告警屏蔽` | ❌ 不相关 |
| `采集配置` | `专题记忆 采集配置` | ✅ 正确 |
| `知识地图` | `知识地图 01-架构总览` | ✅ 正确 |

**结论**：这不是"用向量换字符串"的性能优化，而是**修复一个已经失效的召回质量门**。

### 2.5 `ki-search` 不传 `--tags` 时现在的行为

```text
① 枚举标签   vectorListTags(每个 scope)      vector-client.ts:1855
   └─ listIds(scope) 全量 → 批量 fetch 取 tag 字段 → 计数
      默认倍增到取全（LIST_ALL_LIMIT=10000 起，SCAN_HARD_CAP=1,280,000 封顶）
      ★ 无 tag 的向量被跳过（vector-client.ts:1878 `if (tag.length===0) continue`）

② 配额放大   topk = limit × tag 数 (+隐藏补位)   search.ts:536-537
   实测 monitor-memory 有 226 个 tag → 10×226=2260 → 被截到 SEARCH_TOPK_MAX=1000
   ★ 日志报"部分 tag 的召回可能减少"

③ 单次 OR 检索   vectorSearch({tags: [...全部 tag], limit: topk})   search.ts:602

④ 按 tag 分组限额 + 优先级排序   search.ts:622-633
   perTagLimit = limit×(多库?2:1)
   TAG_PRIORITY = ['ki-search','ki-relation','ki-path']   search.ts:39

⑤ 恢复优先级 + 去重 + 截断   search.ts:914-921
```

**实测印证**（monitor-memory，limit=10，搜"告警收敛"）：

| 位置 | tag | 分数 | 内容 |
|---|---|---|---|
| 1-7 | ki-search | 0.0149~0.0246 | 告警后台全链路、IssueQueryHandler… |
| 8 | ki-relation | **0.0325** | 告警四级收敛 |
| 9 | ki-relation | **0.0260** | 节点管理门面 |
| 10 | ki-relation | **0.0192** | Issue 聚合 |

第 8-10 条分数全部高于第 1 条正文，但因为 `TAG_PRIORITY` 被压到末尾。

**这个设计的问题**：
- 第 ② 步的配额算法（`limit × 标签数`）对小标签极不划算，226 个标签里 220 个可能只有 1 条向量
- topk 被引擎上限 1000 截断后，正文召回反而变少
- 每次检索都要全量扫描标签（ai-docs 39464 条）

**v4 改为不传 tags = 不加任何 tag 过滤**（`buildScopeTagFilter` 在 tag 列表为空时只返回 scope 条件，`vector-client.ts:1591` 已支持）。

---

## 3. 拍板记录

### 3.1 v3 已确认（2026-11-30）

| # | 问题 | 结论 |
|---|---|---|
| Q1 | `ki-path` / `ki-relation` 是否都改 | **都改** |
| Q2 | 是否保留向量兼容 | **不做兼容**，完全走新逻辑 |
| Q3 | 是否新建"内置路径文档" | **不新建**，从 `group-index.json` 派生 |
| Q4 | `ki search` 标题召回能力 | **保留**（本地实现） |
| Q5 | 存量辅助向量 | 一次性清理，可后置 |

### 3.2 v4 追加确认（2026-12-01）

| # | 问题 | 结论 |
|---|---|---|
| Q6 | `ki-search` 是否保留 | **删除**，不做兼容 |
| Q7 | chunk 是否加 relation 名前缀 | **不加**，任何位置都不加（整条撤销） |
| Q8 | 存量数据怎么处理 | **删 scope，重新导入**（不做迁移） |
| Q9 | `--tags` 用户标签是否保留 | **保留**，是正常的业务标签查询 |
| Q10 | 用户标签是否多写向量 | **不多写**，一份内容一条向量 + `tags` 数组字段 |

> Q10 附带的技术前提已由原型验证通过（§4.3）。

---

## 4. 方案

### 4.1 四个能力，全部本地化 / 语义简化

```text
能力 1 · 路径模糊匹配（原 ki-path 用途）
  group-resolve.ts:192
    searchPath(userInput,'ki-path',scope)          [向量 + embedding]
      ↓
    matchPath(userInput, scope)                    [本地二元组匹配]

能力 2 · 关系名模糊兜底（原 ki-relation 用途之一）
  get-module-info.ts:241
    searchPath(relation,'ki-relation',scope)       [向量 + embedding，跨全库]
      ↓
    matchRelation(relation, groupData)             [本地，只扫当前组]

能力 3 · 默认检索（原 ki-search + 多 tag OR）
  search.ts:560-635  vectorListTags 枚举 + topk 按 tag 数放大 + 分组限额
      ↓
    不传 tags → 不加 tag 过滤，全库检索引擎一次 OR 都不做
    传 tags   → 单个 CONTAIN_ANY 过滤（数组字段，见 4.3）

能力 4 · `ki group list` 模糊匹配（原 vectorSearch ki-path 分支）
  query-group.ts:880 / :950  vectorSearch({tags:'ki-path'})
      ↓
    删除该段（改为 matchPath 的候选展示，或整段移除）
```

### 4.2 新增模块 `src/lib/path-match.ts`（约 140 行）

```ts
/** 匹配结果：命中路径 + 分数；未命中返回 null */
export interface LocalMatch { path: string; score: number }

/** 路径模糊匹配：全库路径 → 二元组倒排 → top-N */
export function matchPath(query: string, scope: string, opts?: { topN?: number; threshold?: number }): LocalMatch[]
export function matchPathOne(query: string, scope: string): LocalMatch | null

/** 关系名模糊匹配：只在给定组的 hot_relations 内找 */
export function matchRelation(query: string, relations: Relation[]): LocalMatch | null

/** 测试辅助 */
export function clearPathMatchCache(scope?: string): void
```

**打分规则**（实测有效，纯本地）：

| 情形 | 分数 |
|---|---|
| 归一化后完全相等 | 1.0 |
| 查询被路径包含 | 0.9 |
| 否则 | 二元组 Dice 系数（命中 gram 数 / 查询 gram 数） |
| `< threshold`（默认 **0.5**） | 视为未匹配 |

**归一化**：去掉 `/ \ space _ - .` 与全角空格，转小写。这样 `custom_skills  `（真实存在的双尾空格目录）也能正确匹配。

**缓存策略**：与 `relation-map.ts` 同构——按 `group-index.json` 的 mtime+size 做身份判定 + 10 分钟 TTL + 写后主动失效（`onScopeRelationsInvalidated`）。索引按 **scope 维度**建，不合并。

### 4.3 `tags` 字段改数组（原型验证通过）

> 完整验证报告：`demo/verify/verify-report.md`（6 个脚本 / 47 项断言 / 真实失败 0 项）
> 原型脚本：`demo/verify/probe*.mjs`
> 语法与空值语义的**单一事实源**：`docs/zvec-array-tags.md`（2026-12-01 按实测复核过）。本节只保留需求侧取舍，语法细节以该文档为准，避免两处各修一半。

**为什么改**：`tag` 是单值 `STRING`（`vector-client.ts:633`），一份内容多标签只能多写向量。改成 `ARRAY_STRING` 后一份内容一条向量。

**验证结论**（zvec 0.8.0 原生支持，但官方文档未写语法，语法从原生库二进制逆出）：

| 验证项 | 结论 |
|---|---|
| `ARRAY_STRING` 建表 + INVERT 索引 | ✅ 通过 |
| 写入 JS 数组 / 读回数组 | ✅ 通过 |
| 包含式过滤 | ✅ 通过（语法特殊，见下） |
| 中文标签值 | ✅ 通过 |
| 纯标量过滤（无向量字段） | ✅ 通过 |
| 与 scope 等条件 AND/OR 组合 | ✅ 通过 |
| `deleteByFilter` 按数组删 | ✅ 通过 |
| 检索结果投影 tags 字段 | ✅ 通过 |

**可用语法**（必须照抄，其他写法全部报错）：

```sql
tags CONTAIN_ANY ('api')                     -- 含 api
tags CONTAIN_ANY ('api','采集下发')           -- 含任一（OR）
tags CONTAIN_ALL ('api','decision')          -- 同时含（AND）
tags NOT CONTAIN_ANY ('aux')                 -- 不含（否定只能后缀式！）
scope = 's1' AND tags CONTAIN_ANY ('api')    -- 组合
```

**已验证无效的写法**（勿试）：

```sql
tags ANY 'api' / tags CONTAINS 'api' / contains(tags,'api')
array_contains(tags,'api') / 'api' IN tags / tags = 'api' / tags != ''
tags LIKE '%api%' / NOT (tags CONTAIN_ANY(..)) / !(..) / tags CONTAIN_ANY (1)
```

> 补充：运算符**大小写不敏感**（`contain_any` 可用）；值列表括号**不能省**（`tags CONTAIN_ANY 'api'` 报 `missing ')'`）。

**两条硬约束（必须写进实现，否则静默漏召回）**：

| # | 约束 | 证据 | 后果 |
|---|---|---|---|
| **E1** | `tags` 字段**恒写**，无标签写 `[]`，禁止不写字段或写 `null` | 见下方 E1 展开 | 见下方 E1 展开 |
| **E2** | 单次 `CONTAIN_ANY/ALL` 最多 **32 个值**，超了要分批 | `CONTAIN_ANY(33 个)` → `Contain_* rel expr only support list size no more than 32` | monitor-memory 实测 226 个 tag，超限必报错 |

**E1 展开：这个结论有前提，且漏写字段的后果比"漏召回"更重**

前提是字段声明了 `nullable: true`。`nullable` **默认 false**，此时省略 `tags` 的文档**根本写不进去**（`field[tags] is required but not provided`）——不是漏召回，是数据进不了库。项目 `schema/builder.ts:71` 对所有标量字段硬编码了 `nullable: true`，所以下表成立；按本文档自建库时不能漏这一项。

| 写入形态 | 读回 | `CONTAIN_ANY` | `NOT CONTAIN_ANY` |
|---|---|---|---|
| `tags: []` | `[]` | 不命中 ✅ | **命中** ✅ |
| `tags: ['']` | `['']` | 不命中 ✅ | **命中** ✅ |
| 不写 `tags` 字段 | `undefined` | 不命中 ✅ | **不命中** ❌ |
| `tags: null` | **写入被拒**（`Expected scalar field[tags] to be an array`） | — | — |

实测（6 条文档：`['api','decision']` / `['api']` / `['aux']` / `[]` / `['']` / 省略字段）：`tags NOT CONTAIN_ANY ('aux')` 返回 **4 条**，只有省略字段那条被漏掉。

**⚠️ 比漏召回更严重：`upsert` 省略该字段会静默清空**

项目写路径走的是 `upsert`（`vector-client.ts:1295`）。实测 `nullable: true` 下：

| 操作 | 省略 `tags` 的结果 |
|---|---|
| `insertSync` | `nullable:false` → 报错拒写；`nullable:true` → 新文档，读回 `undefined` |
| `upsertSync` | `nullable:false` → 报错；`nullable:true` → **tags 被清空**（`['api']` → `[]`，不报错） |
| `updateSync` | 保持原值（未提供的字段不动） |

所以 E1 的落法是**写入侧无条件兜底**，不能依赖调用方传对：

```ts
// vectorStore / vectorBulkStore
const tags = params.tags ?? [];   // ✅ 恒写空数组；漏传一次就把已有标签抹掉
```

`null` 必须在进入引擎前转成 `[]`——引擎在写入时直接抛错，不是静默忽略。

**项目侧需改 6 处封装**（zvec 原生支持，但 `src/zvec-engine/` 没暴露）：

| 文件 | 现状 | 改动 |
|---|---|---|
| `src/zvec-engine/types.ts:19` | `ScalarValue = string \| number \| boolean` | 允许 `string[]` |
| `src/zvec-engine/types.ts:25` | `dataType: 'STRING' \| 'BOOL' \| ...` | 加 `'ARRAY_STRING'` |
| `src/zvec-engine/types.ts:95-99` | `Filter` 只有 `== != > < >= <=` | 加 `{ field, op: 'contain_any' \| 'contain_all', values: string[] }` |
| `src/zvec-engine/schema/builder.ts:27-36` | `SCALAR_DATA_TYPE_MAP` 8 项 | 加 `ARRAY_STRING` |
| `src/zvec-engine/filter/compiler.ts:76-77` | 编译成 `field = value` | 新增 `CONTAIN_ANY(...)` 分支 + 32 值自动分批 |
| `src/zvec-engine/filter/compiler.ts:80-92` | `validateValue` 拒绝非标量 | 允许 `string[]` |

> ⚠️ 改 `ScalarValue` 会波及所有使用点。`src/zvec-engine/` 有 **130 个测试用例**（`npm run test:zvec-engine`），必须全绿。

### 4.4 docId 规则变更

```ts
// 现状（vector-client.ts:594）
generateDocId(text, scope, tag) => sha256(text + scope + tag)

// 改后：tag 不再参与
generateDocId(text, scope) => sha256(text + scope)

// FTS 同理（fts-client.ts:84）
// 现状
`fts\0${scope}\0${group}\0${relation}\0${tag ?? ''}\0${text}`
// 改后
`fts\0${scope}\0${group}\0${relation}\0${text}`
```

**后果**：存量所有 docId / ftsId 全部作废 → **必须全量重建**（Q8 已定：删 scope 重导）。

`rebuild-vector.ts:503-507` 会自动回写 `relations-cache.memoryIds`。

### 4.5 改动清单

**新增**

```
src/lib/path-match.ts                        本地匹配内核（倒排 + 打分 + 缓存）
test/path-match.test.ts                      匹配质量与边界
```

**改造（4 个调用点）**

```
src/lib/group-resolve.ts:192                 searchPath → matchPath
src/get-module-info.ts:241                   searchPath → matchRelation
src/search.ts:560-635                        枚举全 tag + 分组限额 → 无 tag 过滤
src/query-group.ts:880 / :950                vectorSearch(ki-path) → matchPath 或直接删除
```

**整体删除**

```
src/lib/path-search.ts                       115 行，唯一职责是调 vectorSearch
src/lib/path-vectorize.ts                    写入 ki-path / ki-relation 向量
src/lib/relation-path-vector.ts              ki-relation 候选重算与删除
src/lib/relation-map.ts 的 aux 部分          byPathContent / resolveAuxHit / getRelationAuxIndex
src/lib/visibility-index.ts 的 path/relation 摘除分支
src/lib/visibility-queue.ts 的 writeRelation / writePath
src/lib/vector-client.ts::vectorListAuxDocsByGroups
import.ts / rebuild-vector.ts 的 pathEntries  （实测 pathEntries 仅这两处有；sync-relation / delete-relation 不在其中，二者分别走 tags:'ki-relation' 与 deletePathVector/generateDocId(...,'ki-path')，需单独删）
relation-edit-publish.ts:106-127              停写 ki-relation / ki-search
group-delete.ts 的辅助向量清扫段
src/lib/constants.ts:93,96                    DEFAULT_TAGS / RESERVED_TAGS（DEFAULT_TAGS 实测无引用，可直接删）
```

**保留但需改造（用户标签，Q9）**

```
TAG_FIELD / buildScopeTagFilter               保留，tag 类型改 ARRAY_STRING
vectorListTags                                保留（`ki tag list` 靠它；只是不再用于 search 的默认分支）
                                              ⚠️ 但内部实现必须改：现在用 String(fields[TAG_FIELD]) 取值，
                                                 字段变数组后多标签会被拼成 "api,decision" 单独计数
vectorListDocs                                保留（`ki doc list --tags` 靠它）
--tags 参数（import / sync / doc-list / search / restore）  保留
relation.tags 元数据                         保留
前端标签筛选 UI                              保留
scope clear --tags                           保留（但不能传三个已删名）
```

**必须一并改的读路径（原清单遗漏，🟢 实测）**

`vector-client.ts` 有 5 处按字符串取 `TAG_FIELD`：1168 / 1244 / 1710 / 1797（内联 `String(d.fields[TAG_FIELD])`）与 1876（`const raw = ...` 后 `String(raw)`）。字段变数组后：

```ts
String(['api'])            // → "api"           单标签恰好正确
String(['api','decision']) // → "api,decision"  多标签静默产出错误值
```

单标签恰好对、多标签静默错，是**最容易漏测的一类污染**：A10/A11 验收时表现为"标签显示成 api,decision"，排查成本高。FIX-4 必须同步改为按数组逐个展开。

**同批必须修的两个既有缺陷（不改会被新代码撞上）**

| 位置 | 问题 | 实测 | 处理 |
|---|---|---|---|
| `compiler.ts:64` | `{ not }` 编译成前缀式 `NOT (...)`，引擎只认后缀式 | `NOT (tag = 'A')` → `syntax error: extraneous input ')'`（标量字段同样不支持） | `not` 分支是死代码，删除或降级为 `!=`（仅限单条件、非数组字段） |
| `compiler.ts:97` | `renderValue` 对反斜杠做 `\\` 双写，但引擎里反斜杠**不是**转义字符 | 值 `C:\path\doc` 用当前产物查不到，原样单写才命中 | 只转义 `'`，不动反斜杠；另有两类值（`a\'b`、`x\`）无法表达，需写入侧拦截 |

**文档同步**

```
docs/architecture.md:153-157  三层标签 → 用户标签（数组）
docs/cli.md:758/1095/1789     --rebuild-vector 说明、--tags 保留名
docs/group.md:82/87/101       辅助向量清扫段
docs/import.md:108            关系/路径辅助向量停止
```

### 4.6 对外行为变化（必须显式报错，不静默）

| 命令/参数 | 现在 | 改后 |
|---|---|---|
| `ki search --tags ki-path` | 走向量检索 / 报引擎错 | **400 报错**：「`ki-path` / `ki-relation` / `ki-search` 已取消，不再支持按内建 tag 检索」 |
| `ki search --tags ki-relation` | 同上 | 同上 |
| `ki search --tags ki-search` | 走向量检索 | 同上（**用户仍可不传 tags 做全库检索**） |
| `ki search` 不传 tags | 枚举全 tag → `limit × 标签数` 配额 → 分组限额 | **不加 tag 过滤**，一次普通检索 |
| `ki search --tags api` | 单 tag 检索 | 单 tag 检索（`CONTAIN_ANY`，语义不变） |
| `ki restore --rebuild-vector` | 建三类向量 | 只建内容向量 + FTS |
| `ki group delete` 输出 | 含「辅助向量清扫」 | 该段消失 |
| `ki tag list` | 返回三个内置名 + 用户标签 | 只返回用户标签 |
| `ki scope clear --tags ki-search` | 只清内容向量 | **报错**，提示改用全量 clear 或按自定义标签 |

### 4.7 技术风险与取舍

| # | 风险 | 影响 | 处理 |
|---|---|---|---|
| R1 | **跨库同名路径**：`错误库/采集配置`、`知识地图/05-元数据管理` 在多库都存在 | 合并索引会把 A 库的组返回给 B 库 | **按 scope 建索引**（N13/N14） |
| R2 | **FTS-only 库**（`import --no-vector`）无内容向量 | 若连带删除全文降级分支，这类库检索直接失效 | **只动 tag 相关部分，不动 `search.ts:570-585` 的降级分支** |
| R3 | 阈值需按真实语料校准 | 太高漏配、太低误配 | §4.8 已实测：真 1.00 / 假 ≤0.14，0.5 有 0.36 间隔 |
| R4 | 中文二元组对长词不敏感（`告警收敛` 命中 `数据流 告警屏蔽` 得 0.18） | 少数语义相近但用词不同的组匹配不到 | 这比现在「必给 top-1 的错误答案」更好；需补同义词表时不改架构 |
| R5 | **`tags` 字段缺写导致静默漏召回** | 见 §4.3 E1 | `vectorStore` / `vectorBulkStore` 内兜底 `tags ?? []` |
| R6 | **32 值上限**（§4.3 E2） | monitor-memory 226 个 tag 会超限 | `compiler.ts` 内部自动分批，对调用方透明 |
| R7 | **`zvec-engine` 130 个测试**受 `ScalarValue` 类型变更波及 | 可能大面积失败 | 改完跑 `npm run test:zvec-engine`，失败项按实际语义修 |
| R8 | 引擎语法无官方文档（从二进制逆出） | 升级 zvec 可能破坏 | 在 `compiler.ts` 加注释注明来源 + 加契约测试锁住语法 |
| R9 | 表达式过长（226 tag / 32 ≈ 8 批，**实测 2338 字符**） | 解析开销：已实测该长度正常返回；单文档 1000 个标签、单标签 4096 字符亦正常 | 长度本身不是瓶颈；上线前仍建议在 monitor-memory 复测一次 |

### 4.8 性能实测（本机，纯内存，逐 scope）

| scope | 路径条数 | 建倒排索引 | 单次查询 |
|---|---|---|---|
| ai-docs | 912 | **20.8 ms** | **0.086 ms** |
| monitor-memory | 215 | **2.0 ms** | **0.050 ms** |
| monitor-xperts | 121 | **1.5 ms** | **0.110 ms** |
| monitor | 33 | **0.3 ms** | **0.020 ms** |
| nodemgr | 1 | **0.02 ms** | **0.006 ms** |

其它关键耗时：

| 操作 | 规模 | 耗时 |
|---|---|---|
| 全库路径合并建索引（仅基准，实际按 scope 建） | 1291 条 | 25.1 ms |
| 读全部 relation 分片 | ai-docs 810 分片 / 2545 条 | **42 ms**（已由 `relation-map.ts` 缓存） |
| 对比：现有向量兜底（含 1 次 embedding 网络请求） | — | **93–156 ms** |

**匹配质量实测**（1291 条全库路径，阈值 0.5）：

| 查询 | top-1 | 分数 |
|---|---|---|
| `采集配置` | `错误库/采集配置`（另有 2 个同名组，见 N3） | 1.00 |
| `数据链路` | `数据链路专家` | 1.00 |
| `知识地图` | `知识地图/05-元数据管理` | 1.00 |
| `告警屏蔽` | `数据流/告警屏蔽` | 1.00 |
| `完全不存在的分组XYZ` | **最高 0.10，被阈值挡住 → 未匹配** | 0.10 |
| `xyz不存在的组` | **最高 0.14，被阈值挡住 → 未匹配** | 0.14 |

**阈值 0.5 是有效分界线**：真查询 1.00、假查询 ≤0.14，中间有 0.36 安全间隔。

### 4.9 为什么不复用现有的 FTS

| 方案 | 优势 | 为什么不用 |
|---|---|---|
| 路径写入 FTS Collection | 复用现成能力 | **FTS 索引挂在 zvec 上**，正是本次要绕开的风险面；路径是短文本，BM25 打分不稳定 |
| 查 `group-index.json` 线性扫（不做倒排） | 实现最简单 | 1291 条实测约 28ms/次；倒排 0.09ms，**差 300 倍** |
| 引入 `fuse.js` 等第三方库 | 现成模糊搜索 | 新增依赖，算法面向英文；中文路径无空格分隔，二元组更合适 |
| **自建二元组倒排（本方案）** | 零依赖、纯内存、0.09ms | — |

### 4.10 关于「复用前端模糊匹配」

用户原话：「当前前端页面就支持 group 路径和 relation 名称模糊匹配，也是纯内存，直接复用就可以了」。

**核实结论：不能直接复用代码，只能复用口径。**

`web/src` 的实现是 `matchDocQuery`（`src/lib/doc-path.ts:100-106`）：

```ts
if (doc.name.toLowerCase().includes(normalizedQuery)) return 'name';
return normalizeSearchQuery(logicalDocPath(doc)).includes(normalizedQuery) ? 'path' : null;
```

| 差异 | 前端（`matchDocQuery`） | 需求 4（`ki group list`） |
|---|---|---|
| 输入 | **文档列表**（`relations-cache`） | **一个路径字符串** |
| 输出 | `'name'` / `'path'` / `null`（布尔式） | 候选路径列表 + 分数 |
| 数据源 | 文档元数据 | `group-index.json` 树 |

而且**代码层面也 import 不了**：`chunk.ts` 注释明确写「web 与 src 是两套 tsconfig，无法跨目录 import」。

**可复用的是已有纯内存结构**：`group-resolve.ts` 的 `pathExistsInTree` / `findLongestExistingPrefix` / `getDirectChildren` 全是纯内存，现在只是第 7 步多跳了一次向量。把第 7 步换成 `path-match.ts` 的二元组匹配，其余四层逻辑不动。

---

## 5. 影响面

| 受影响功能/方 | 影响类型 | 程度 | 证据 | 建议处理 | 需拍板 |
|---|---|---|---|---|---|
| `group list` / `get module info` 模糊兜底 | 展示 | 无感（质量提升） | 🟢 实测 | 直接替换 | — |
| `ki search` 不传 tags | 展示 | 无感（性能提升） | 🟢 实测 | 删掉枚举 + 配额 | — |
| `ki search --tags ki-*` | **外部契约** | **破坏** | 🟢 代码 | 显式报错 + 迁移提示 | ✅ Q6 |
| `--tags <自定义>` | 展示 | 无感 | 🟢 代码 | 改数组字段，语义不变 | ✅ Q9 |
| `restore --rebuild-vector` | 流程 | 破坏（少建两类） | 🟢 代码 | 改文档 | — |
| 删除/隐藏/移动链路的向量清扫 | 数据 | 无感（无需清扫） | 🟢 代码 | 整段删 | — |
| `contentVectorTags()` 白名单 | 内部 | **失效**（不再有内置 tag 区分） | 🟢 代码 | 改为恒等或删除 | — |
| 30 个测试文件 / 144 处断言（含 ki-search；其中 **23 文件 / 109 处**涉及辅助 tag，属包含关系不是相加） | 测试 | 破坏 | 🟢 `grep` | 同批改 | — |
| 前端 `['ki-search']` 硬编码（2 处代码 + 1 处文档说明） | 展示 | 降级 | 🟢 代码 | 改为不传 tags（`BrowsePage.tsx:589`、`SearchPage.tsx:408`；`resourcesPage.ts:787` 是 Skill 名，**不是** tag，勿改） | — |
| 存量 50387 条向量（三个内置 tag，占 98.7%） | 数据 | **需全量重建** | 🟢 实测 | 删 scope 重导（Q8） | ✅ Q8 |
| `zvec-engine` 130 个测试 | 测试 | 可能破坏 | 🟡 | 改完跑全量 | — |
| FTS-only 库（`import --no-vector`） | 展示 | 无感 | 🟢 代码 | **保留降级分支** | — |

---

## 6. 负向需求

| # | 场景 | 要求 |
|---|---|---|
| N1 | 查询为空 / 全是符号 | 直接返回未匹配，不退化为全表返回 |
| N2 | 匹配分数低于阈值 | 返回「未匹配」+ 可用顶层 Group 列表，**不得硬给 top-1** |
| N3 | 同名歧义（`采集配置` 命中 3 个组） | 返回候选列表，由调用方按现有 `candidates` 分支处理 |
| N4 | `group-index.json` 缺失/损坏 | 返回未匹配 + 原因，不崩溃、不臆造 |
| N5 | 缓存与磁盘不一致（跨进程写入） | 按 mtime+size 身份判定失效 |
| N6 | embedding 服务不可用 | **本地匹配依然可用**（净增益） |
| N7 | 用户显式传 `--tags ki-path/ki-relation/ki-search` | 显式报错，不静默忽略 |
| N8 | FTS-only 库检索 | 保留原有全文降级分支 |
| N9 | 超大库（万级 group） | 建索引 < 250ms（912 条实测 20.8ms，线性外推） |
| N10 | 组名含空格 / 全角空格 / 特殊符号 | 归一化处理（实测 `custom_skills  ` 双尾空格可正确匹配） |
| N11 | **目标组存在但无任何文档**（102 个） | 路径补全**必须命中**（用树） |
| N12 | **组名含 `-01` 形态的独立文档** | 匹配只做名前缀归一，不做 chunk 后缀剥离 |
| N13 | **跨库同名路径** | **必须按 scope 分别建索引**；视图检索逐成员库匹配并合并 |
| N14 | **视图（多成员库）下的路径匹配** | 逐个成员库匹配后按分数合并；同分保留 scope 标注 |
| **N15** | **无标签文档**（`tags: []`） | 默认检索**必须召回**；按标签过滤时**不被误排除**（§4.3 E1） |
| **N16** | **标签数超过 32 个** | 自动分批，不报错（§4.3 E2） |
| **N17** | **用户传了空 `--tags ""`** | 视为不传，走全库检索，不报错 |
| **N18** | **`tags` 字段写入 `null`** | 引擎会拒绝，需在应用层拦掉并转成 `[]` |

---

## 7. 缺口回扫（六维）

| 维度 | 结论 |
|---|---|
| 场景完整性 | ✅ 四个能力（路径 / 关系名 / 默认检索 / group list）全有对应方案 |
| **验收标准可达性** | ✅ 已补 §8.2 匹配质量基准 + §8.5 数组字段验收 |
| 需求一致性 | ✅ Q6「删 ki-search」与 Q9「保留 --tags」不冲突：前者删**内建语义**，后者是**用户标签** |
| 角色-需求对齐 | ✅ CLI / MCP / HTTP / Web 四个入口走同一套 `path-match` 与同一套 tag 语义 |
| 边界/异常覆盖 | ✅ N1-N18（新增 N15-N18 覆盖数组字段三类空值与标签数上限） |
| 术语一致性 | ✅ 统一「内建 tag」（三个已删）/「用户标签」（`--tags`）/「本地匹配」 |

---

## 8. 验收标准

### 8.1 功能验收

| # | 用例 | 预期 |
|---|---|---|
| A1 | `ki group list 知识地图 -s ai-docs` | 不再崩溃；**当前 ai-docs 无此路径**，应返回未匹配（正例改用 monitor-memory） |
| A2 | `ki search -s ai-docs -q "知识地图" --tags ki-path` | 显式报错（4xx），提示三个内建 tag 已取消 |
| A3 | `ki group list 完全不存在的分组XYZ -s monitor-memory` | 返回「未匹配」+ 可用顶层 Group 列表 |
| A4 | `ki group list 采集配置 -s monitor-memory` | 返回候选列表（3 个同名组） |
| A5 | `ki get-module-info <group> <错误的关系名>` | 返回未匹配或近似项（≥0.5），不再必给 top-1 |
| A6 | `ki search -s monitor-memory -q "数据链路" --limit 10` | 结果数量与质量不低于改造前 |
| A7 | 断网 / embedding 服务不可用 | 路径与关系名兜底**仍然可用** |
| A8 | `ki group list <只有路径无文档的组>` | 能命中并显示「暂无 Relations」 |
| **A9** | `ki search -s monitor-memory -q "告警收敛" --limit 10` | 不再有 tag 分组限额；总数 ≤ limit 且全部来自内容向量 |
| **A10** | `ki search -s monitor-memory -q "xxx" --tags api` | 用户标签过滤正常（`CONTAIN_ANY`） |
| **A11** | 同一文档打 `api` + `decision` 两个标签 | 库内**只有 1 条向量**，`tags` 字段为 `['api','decision']` |

### 8.2 匹配质量基准

用 6 条真实查询 + 3 条不存在的假查询建基准：

- 真查询 top-1 必须命中**语义正确**的组（人工判定）
- 假查询**必须返回未匹配**（现在 3/3 都会编造结果）

> 参考值（§4.8 实测）：真查询 1.00，假查询最高 0.10 / 0.14。若实施后真查询明显低于 0.9，或假查询超过 0.5，说明实现与基准不符。

### 8.3 性能验收

| 项 | 门槛 |
|---|---|
| 单次路径匹配（912 条，最大单库） | < 5 ms（实测 0.086 ms） |
| 单次关系匹配（组内 ≤ 66 条） | < 1 ms |
| 建索引（912 条） | < 100 ms（实测 20.8 ms） |
| 端到端 `group list` | 不慢于改造前（0.74 s） |
| **`ki search` 不传 tags（monitor-memory，226 tag 库）** | **快于改造前**（省掉全量标签扫描） |

### 8.4 回归验收

- `test/path-match.test.ts` 全绿
- 30 个测试文件 / 144 处含 ki-* 的断言（其中 23 文件 / 109 处涉辅助 tag），全部改造后通过
- `npm run test:zvec-engine` **130 个用例全绿**
- 既有 `test/search.test.ts` / `test/query-group.test.ts` / `test/get-module-info.test.ts` 无新增失败

### 8.5 数组字段验收（§4.3 原型已验，需在真实代码复验）

| # | 用例 | 预期 |
|---|---|---|
| B1 | 无标签文档写入 | `tags: []`，检索能召回 |
| B2 | 单标签 / 多标签文档 | `tags: ['api']` / `['api','decision']`，各 1 条向量 |
| B3 | `--tags api` 检索 | `CONTAIN_ANY ('api')`，命中 B2 两者 |
| B4 | 33 个标签同时传入 | 自动分批，不报错 |
| B5 | 写入 `tags: null` | 应用层拦掉转 `[]`，不抛引擎错 |
| **B6** | **`upsert` 更新已有文档且未传 tags** | **标签保持不变**（不得静默清空；`?? []` 兜底生效） |
| **B7** | **多标签文档的读回与展示** | 返回 `['api','decision']`，`ki tag list` 分别计两个标签，**不得出现 `"api,decision"` 这一合成值** |
| **B8** | **既有 `not` 过滤器调用** | 改造后不再产出前缀式 `NOT (...)`；若保留该能力，须真实引擎执行通过 |

---

## 9. 实施批次

| 批次 | 范围 | 能否独立验证 | 依赖 |
|---|---|---|---|
| **FIX-1** | 新增 `path-match.ts` + 单测；替换 `group-resolve.ts` 的路径兜底 + `query-group.ts:880/950` | ✅ `group list -s ai-docs` 不再崩 | — |
| **FIX-2** | `get-module-info.ts` 关系名兜底 + `search.ts` 无 tag 过滤改造 | ✅ A5 / A6 / A9 | FIX-1 |
| **FIX-3** | **交给 REQ-20261201-001**（zvec-engine 数组字段支持，独立需求） | ✅ 8.5 B1-B5 | REQ-20261201-001 |
| **FIX-4** | `TAG_FIELD` 改 `ARRAY_STRING`；删三个内建 tag 的写入/清扫；docId 规则变更；**5 处读路径 `String(TAG_FIELD)` 同步改数组**（见 §4.5） | ✅ A11 | FIX-3 |
| **FIX-5** | 常量收缩、`--tags ki-*` 报错、文档同步、测试改造 | ✅ 全量回归 | FIX-4 |
| **FIX-6**（部署动作） | 删 scope → 重新 import → 重建 FTS | ✅ A1-A11 全过 | FIX-5 |

> **FIX-6 的顺序不能颠倒**：FTS 的 id 含 tag 段，docId 也含 tag，代码上线后必须全量重建，不能增量补写。
>
> **FIX-6 的旧库保护（待确认 #6 已定）**：`buildOpenConfig`（`vector-client.ts:663`）需补传 `schemaAssert`，断言 `tags` 字段为 `ARRAY_STRING`。否则旧库会以旧 schema 继续工作，写入新格式时静默失败。`assertSchemaMatch` 已在 `validator.ts:139` 实现，只需接线。
>
> **为什么必须重导、不能原地改 schema（🟢 实测 0.8.0）**：zvec 的 schema 变更 API 对字符串类字段**全部不可用**——
>
> | 操作 | 结果 |
> |---|---|
> | `alterColumnSync` STRING → ARRAY_STRING | ❌ `this operation requires a numeric field; field[tag] has type STRING` |
> | `dropColumnSync('tag')` | ❌ 同上 |
> | `addColumnSync` 新增 STRING/ARRAY_STRING | ❌ 同上（新增 INT64 成功） |
> | `createIndexSync` 给已有 ARRAY_STRING 建 INVERT | ✅ 可用 |
>
> 且旧库用新代码直接跑会双失败：写入报 `Expected scalar field[tag] to be a string`，`CONTAIN_ANY` 报 `Contain_* rel expr only works with array data type`。**Q8（删 scope 重导）不是保守选择，是唯一可行路径**。
>
> **FIX-3 已拆为独立需求**：`REQ-20261201-001`（zvec-engine 数组字段支持）。本需求的 FIX-4 依赖它完成。
>
> **分批发布的中间态**：FIX-1/2 只动本地匹配、不动 tag 体系，可独立上线——此时 `ki search` 仍走旧的全 tag 枚举，`--tags ki-search` 仍可用（与 FIX-5 的报错行为共存，属预期）。**FIX-4 起不可拆**：TAG_FIELD 变数组与 docId 变更必须与重建同批，中途暂停会得到"新旧混合库"。上线前需明确停服窗口（见 §10 #8）。

---

## 10. 待确认清单

| # | 项 | 验证方法 | 状态 |
|---|---|---|---|
| 1 | 阈值 0.5 是否合适 | 用 §8.2 基准跑一遍 | 待实施时校准 |
| 2 | `--tags ki-*` 报错的 HTTP 状态码 | CLI 建议 exit 2；HTTP 建议 400 | 待定 |
| 3 | 是否同步给 MCP 工具加迁移提示 | `ki_search` 的 `tags` 参数描述需更新 | 待定 |
| 4 | **32 值分批放引擎层还是应用层** | 放 `compiler.ts` 内部（透明）vs 上层按标签分组查 | 倾向引擎层，需实测 226 tag 表达式开销 |
| 5 | **`contentVectorTags()` 是否直接删除** | 无内建 tag 后它恒等于「全部」；调用点仅 3 处（`visibility-index.ts:305`、`delete-relation.ts:667`、`content-vector-match.ts:41`） | ✅ **已定：删除**，三处改为直接按 id 删除 |
| 6 | **schema 变更后旧集合怎么处理** | `schemaAssert` 接口存在（`types.ts:59-65`）但全仓无人传，`validator.ts:133` 那段永不执行 → `STRING → ARRAY_STRING` 不会在 open 阶段报错 | ✅ **已定：加**。在 `buildOpenConfig` 传 `schemaAssert`（含 `tags: ARRAY_STRING`），让旧库 fail-loud 提示重导 |
| 7 | **§2.2 合计与占比已按逐库表订正** | 旧值 25011/≈50387/47257/93.8% 混用了两个分母；新值 28141/51063/50387/98.7% | ✅ **已订正**。引用该结论的其它文档需同步 |
| 8 | **ai-docs 全量重建的耗时与停服窗口**（39464 条向量 + 810 分片） | 在测试库跑一次 `rebuild-vector` 计时；据此定 FIX-6 的窗口与通知口径 | 待实施时实测 |
| 9 | **§4.8 路径条数无法用本机副本复现**（本机 monitor-memory `group-index.json` 为 36 条，文档写 215） | 确认统计口径（是否含 relation 层 / 是否取自另一份数据）；本机 `kb/` 只有部分库 | 待确认口径 |
| 10 | **`docs/zvec-array-tags.md` 作为语法单一事实源** | §4.3 已改为引用它，只保留需求侧取舍；后续语法变更只改一处 | ✅ **已定** |

---

## 11. 关键假设

| ID | 内容 | 错了会怎样 | 验证方法 |
|---|---|---|---|
| H1 | `group-index.json` 是全部 group 路径的**唯一**权威来源 | 用分片代替会漏 102 个空组 | 已核：树 912 ⊃ 分片 810 |
| H2 | `relation-map.ts` 的 `byGroup` 覆盖全部有文档的组 | 标题召回会漏 | 已核：遍历 `readAllGroupCaches` 全量（810 组） |
| H3 | 二元组匹配对中文近似"分词匹配" | 长词质量不足需补同义词表 | §8.2 基准；实测 5 条真查询 top-1 均 1.00 |
| H4 | 单库路径规模短期不暴涨（最大 912 条） | 涨到 10 万条需改增量索引 | N9 验收 |
| **H5** | **zvec 数组字段语法在 0.8.0 可用** | 升级后可能破坏 | 已由原型验证（§4.3）；需加契约测试锁住 |
| **H6** | **`tags` 恒写 `[]` 可保证过滤不漏** | 漏写会导致静默漏召回 | §4.3 E1 实测；需在 `vectorStore` 兜底 |

---

## 12. 建议下一步

1. **评审本文档**（重点 §4.3 数组字段两条硬约束 + §10 待确认 5 项）
2. 评审通过后 → 实施 FIX-1（规模最小，可独立验证）
3. FIX-3 需先确认 `zvec-engine` 的 130 个测试改造量

---

## 附：v3 → v4 变更摘要

| 项 | v3 | v4 |
|---|---|---|
| 删除范围 | `ki-path` + `ki-relation` | **+ `ki-search`** |
| `tags` 字段 | `STRING`（不变） | **`ARRAY_STRING`** |
| docId 规则 | 不变 | **去掉 tag 参数** |
| chunk 前缀 | 无 | **无**（曾讨论，已撤销） |
| `ki search` 不传 tags | 枚举全 tag + 配额 | **不加 tag 过滤** |
| 存量处理 | 清理辅助向量（可后置） | **删 scope 重导**（必须） |
| 验收条目 | A1-A8 | **A1-A11 + B1-B5** |
| 负向需求 | N1-N14 | **N1-N18** |