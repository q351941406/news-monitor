import { pgTable, text, bigint, jsonb, timestamp, boolean } from 'drizzle-orm/pg-core'

// 原始内容表
export const rawItems = pgTable('raw_items', {
  id: text('id').primaryKey(), // 来源:原始ID，如 "github:owner/repo"
  source: text('source').notNull(), // 数据源标识
  title: text('title'), // 标题
  url: text('url').notNull(), // 原文链接
  rawData: jsonb('raw_data').notNull(), // 原始数据
  isRead: boolean('is_read').default(false).notNull(), // 已读状态
  readAt: bigint('read_at', { mode: 'number' }), // 首次标记已读的时间戳（清理保留期用，未读为 NULL）
  fetchedAt: bigint('fetched_at', { mode: 'number' }).notNull(), // 抓取时间戳
  createdAt: timestamp('created_at').defaultNow(),
  aggregatedAt: timestamp('aggregated_at'), // 主题聚合时间（NULL=尚未聚合，队列按此消费）
})

// AI 分析结果表
export const aiAnalysis = pgTable('ai_analysis', {
  itemId: text('item_id')
    .primaryKey()
    .references(() => rawItems.id, { onDelete: 'cascade' }),
  summary: text('summary').notNull(), // 一句话摘要
  details: text('details'), // 详细内容
  processedAt: timestamp('processed_at').defaultNow(),
})

// 主题聚合表
export const topicGroups = pgTable('topic_groups', {
  id: text('id').primaryKey(),
  source: text('source').notNull(), // 数据源
  topic: text('topic').notNull(), // 主题名称
  summary: text('summary').notNull(), // 主题概括
  createdAt: timestamp('created_at').defaultNow(),
})

// 主题-新闻关联表
export const topicItems = pgTable('topic_items', {
  topicId: text('topic_id').references(() => topicGroups.id, { onDelete: 'cascade' }),
  itemId: text('item_id').references(() => rawItems.id, { onDelete: 'cascade' }),
})

// 运行日志表 - 记录每次 scrape/ai-process/topic-aggregate 的执行结果
export const runLogs = pgTable('run_logs', {
  id: text('id').primaryKey(), // UUID
  source: text('source').notNull(), // 数据源: github / producthunt / twitter
  stage: text('stage').notNull(), // 执行阶段: scrape / ai-process / topic-aggregate
  status: text('status').notNull(), // 状态: success / failure
  itemsCount: bigint('items_count', { mode: 'number' }).default(0).notNull(), // 处理条数
  durationMs: bigint('duration_ms', { mode: 'number' }).default(0).notNull(), // 耗时(毫秒)
  error: text('error'), // 错误信息 (status=failure 时)
  startedAt: timestamp('started_at').defaultNow().notNull(), // 开始时间
})

/**
 * 抓取快照（调试用，不属于内容域）
 *
 * 每个源只保留最近一份。用途：设置页「提示词效果测试」需要真实的原始批次——
 * X 在入库前就由 AI 筛掉了不收录的推文，`raw_items` 里根本看不到它们。
 * 本表不参与展示 / 计数 / 聚合，下一次抓取直接整行覆盖（upsert）。
 */
export const scrapeSnapshots = pgTable('scrape_snapshots', {
  source: text('source').primaryKey(),
  capturedAt: bigint('captured_at', { mode: 'number' }).notNull(),
  itemCount: bigint('item_count', { mode: 'number' }).notNull(),
  items: jsonb('items').notNull(), // RawItem[] 原样
})
export type ScrapeSnapshot = typeof scrapeSnapshots.$inferSelect
export type NewScrapeSnapshot = typeof scrapeSnapshots.$inferInsert

// 类型导出
export type RawItem = typeof rawItems.$inferSelect
export type NewRawItem = typeof rawItems.$inferInsert
export type AIAnalysis = typeof aiAnalysis.$inferSelect
export type NewAIAnalysis = typeof aiAnalysis.$inferInsert
export type RunLog = typeof runLogs.$inferSelect
export type NewRunLog = typeof runLogs.$inferInsert

/** AI 提示词模板（设置页可配，key 参见 src/lib/prompts.ts） */
export const aiPrompts = pgTable('ai_prompts', {
  key: text('key').primaryKey(), // 模板键，如 github-single-summary
  template: text('template').notNull(), // 带 {{变量}} 占位符的模板正文
  updatedAt: timestamp('updated_at').defaultNow().notNull(), // 最近一次手动修改时间
})
export type AIPrompt = typeof aiPrompts.$inferSelect
export type NewAIPrompt = typeof aiPrompts.$inferInsert

/** AI 调用用量记录（token 统计，供运维仪表盘展示） */
export const aiUsageLogs = pgTable('ai_usage_logs', {
  id: text('id').primaryKey(), // UUID
  operation: text('operation').notNull(), // batchSummarize / singleSummary / topicAggregation
  inputTokens: bigint('input_tokens', { mode: 'number' }).default(0).notNull(),
  outputTokens: bigint('output_tokens', { mode: 'number' }).default(0).notNull(),
  durationMs: bigint('duration_ms', { mode: 'number' }).default(0).notNull(),
  status: text('status').notNull(), // success / failure
  attempts: bigint('attempts', { mode: 'number' }).default(1).notNull(), // 含重试的尝试次数
  createdAt: timestamp('created_at').defaultNow().notNull(),
})
export type AIUsageLog = typeof aiUsageLogs.$inferSelect
export type NewAIUsageLog = typeof aiUsageLogs.$inferInsert
