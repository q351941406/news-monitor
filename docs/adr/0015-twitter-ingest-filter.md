# ADR-0015: X / Twitter 在入库前做 AI 筛选 + 摘要

## 日期

2026-12-20

## 状态

已采纳

## 背景

设置中心已有「X 批量」摘要提示词，但**内容是否值得收录**一直没有提示词可调：
`src/sources/twitter.ts` 用 27 个科技关键词做白名单，`text.toLowerCase().includes(kw)`
命中任意一个才入库，并截取前 20 条。

实测缺陷：

1. **误收**：词表里有 `ai`，`said` / `wait` / `email` / `detail` / `paid` 全部命中；
2. **漏收**：不带关键词的干货（如「MoE 路由的负载均衡踩坑」）一条都进不来，且不可观测；
3. **不可审计**：过滤发生在写库前，被丢的推文在库里没有任何痕迹；
4. **不可运营**：改词表必须改代码发版，设置页无法调整。

产品决策：**抓到的推文全部交给 AI，用一次调用同时完成「是否收录」和「摘要」；
判定不收录的直接不写库。**

## 决策

### 1. 抓取层回归纯数据转换

- 移除 `TECH_KEYWORDS` / `isTechRelated`；`twitterSource.fetch()` 返回 CLI 解析出的全部推文
  （`twitter feed --max 50`，≤50 条），不做内容判断（ADR-0004）。
- 关键词白名单不再保留：留着就是第二套决策源，"为什么这条没进来"永远说不清。

### 2. 入库编排层做一次 AI 判定

新增 `src/lib/ingest.ts`：

- `FILTER_ON_INGEST_SOURCES = new Set(['twitter'])` 登记需要入库前筛选的源；
- `ingestScrapedItems(source, items)`：
  - 普通源 → `storeRawItems(items)`（行为不变）；
  - 筛选源 → `generateBatchSummaryDetailed(items, source)` **一次调用**；
    只把模型返回的条目写入 `raw_items`，并同时写 `ai_analysis`；
    模型没返回的条目 = 判定不收录，**不写库**。
- 模型可能返回不存在的 id / 重复 id：只认本次输入、每个 id 只收一次。

### 3. 提示词与设置页

- **新增 key `twitter-filter-summary`**（不复用 `twitter-batch-summary`）：
  旧 key 的词义是「批量摘要」，生产库若存过定制模板（不含筛选指令），
  改默认值压不过它 —— 筛选会静默失效。换新 key 让新语义从干净的默认模板开始；
  旧行留在库里、不参与运行时。
- 新默认模板 =「筛选标准 + 只返回收录条目 + 摘要」；
  Product Hunt 继续用通用摘要模板（两源语义不同，默认值不再共用）。
- 设置页页签由「X 批量」改为「X 过滤+摘要」；效果测试里「漏条」的话术对 X 显示为「过滤」，
  并解释「没返回 = 判定不收录，抓取时直接不写库」。

### 4. 区分「调用失败」与「判定全不收录」

`generateBatchSummaryDetailed` 返回 `{ results, totalBatches, failedBatches }`：

- `failedBatches > 0`（超时 / 截断 / 非法 JSON）→ **整批不写库并抛错**，run 红掉等重跑；
  绝不能把故障当成「全都不收录」，否则一次 AI 抖动就清空当天内容；
- `failedBatches === 0` 且 `results` 为空 → 合法的「全部不收录」：不写库、不报错。

### 5. 设置页效果测试的数据来源：最近一份抓取快照

- 新增 `scrape_snapshots` 表（每个源一行，主键 `source`）：在调 AI **之前**保存这一批原始条目
  （含后来被丢弃的），每次抓取整行覆盖，只保留最后一份。
- 设置页的 X 效果测试改读快照，而不是 `raw_items` —— 否则库里只剩「已收录」，
  永远测不到筛选行为。没有快照时明确提示「先跑一次抓取」。
- 快照不属于内容域：不参与计数 / 展示 / 聚合 / 归档；写入失败也不阻断入库。

## 影响

- 正面：误收/漏收由语义判断替代关键词；垃圾内容永不进入 `raw_items`，
  不需要在计数 / 待归组 / 归档 / 巡检里维护可见性谓词，也不会有"入库后再删"的窗口；
- 正面：提示词可在设置页调整并跑效果测试，无需发版；
- 正面：成本一天一次调用（50 条推文一次批量），与原「20 条摘要」同一量级；
- **代价：抓取 workflow 现在依赖 AI 凭据**（`scrape-twitter.yml` 早已透传 `AI_*`）。
  AI 故障会让 `Scrape Twitter` run 变红，当天抓到的推文不会入库；
  workflow 自带一次自动重试（120s 后），推文是流式时间线，重试会重新抓取；
- 代价：内容可见性依赖抓取当次成功，不再有"先入库、AI 挂了也能看到原文"的兜底。

## 与 ADR-0009 的关系

ADR-0009 把「抓取」与「富化」拆开，本 ADR 为 **X / Twitter 单源例外**：
推文是流式时间线，垃圾内容没有归档价值；先入库再删除会引入"垃圾短暂可见"的窗口，
并迫使所有读路径增加可见性谓词。GitHub / Product Hunt 仍保持原分工：
抓取只写 `raw_items`，摘要与聚合在 `enrich.yml`。

## 备选（已拒绝）

- **候选表暂存 + enrich 判定**：被丢内容同样不进 `raw_items`，但多一张表、
  多一个"候选内容"概念，且判定前候选会滞留一个富化周期；
- **`raw_items` 加 `triage_status`，判定后删除**：被丢内容短暂入库，
  需要在计数、待归组、归档、巡检处逐一加谓词，漏一处就泄漏；
- **只扩充关键词表**：仍是关键词匹配，误收 / 漏收不可解，且照样要发版。

## 相关

- ADR-0004（净化 Source 接口）、ADR-0009（拆分抓取与富化）、ADR-0012（未归组内容可见性）
- `src/lib/ingest.ts`、`src/lib/prompts.ts`、`src/lib/ai-service.ts`、`scripts/scrape.ts`
- `src/lib/__tests__/ingest.test.ts`、`src/sources/__tests__/twitter.test.ts`
